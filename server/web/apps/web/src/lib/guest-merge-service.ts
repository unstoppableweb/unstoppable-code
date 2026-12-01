import { moveLedgerScopesToMergedAccount } from '@/lib/ledger/account-binding';
import { loggerFor } from '@/lib/logger';
import { pullRequestOwnerScopeKey } from '@/lib/telemetry/pull-request-owner-scope';
import { Prisma } from '../../generated/client';
import { CLOUD_WORKSPACE_REVISION_BUMP } from '@/lib/cloud/cloud-workspace-revision';

const logger = loggerFor('guest-merge-service');

/**
 * Re-own every row a guest (anonymous) user owns onto the real user, then retire
 * the guest shell — deleted when nothing depends on it, tombstoned when
 * something does. Runs inside the same transaction that mints the real API key
 * so the account payload the desktop receives already reflects merged ownership.
 *
 * Each model is handled against its ACTUAL unique key — there is no single
 * blanket key across models:
 * - `OAuthLink`      `@@unique([userId, provider])`
 * - `Workspace`      `@@unique([createdByUserId, clientLocalId])`
 * - `Worktree`       `@@unique([workspaceId, createdByUserId, clientLocalId])`
 * - `SharedPlan`     `@@unique([createdByUserId, clientLocalPlanId])`
 * - `Pipeline` / `CustomSkill` / `SkillCollection` — no cross-user unique key,
 *   so re-owning never collides.
 * - most worktree-scoped telemetry (`Plan`, `PipelineRun`, `TranscriptTurn`,
 *   `WorktreeSummary`) is scoped by `worktreeId`; `WorktreePullRequest` also
 *   has creator/URL/owner-scope identity, so its post-merge collisions are
 *   removed before re-owning.
 * - `LedgerScope`    `externalId @unique` (the desktop's ledger ID), so
 *   re-owning never collides. The merge itself is kept as a
 *   `LedgerMergedAccount`, keyed by the guest's external ID.
 * - revision/comment authorship (`*Revision.savedByUserId`,
 *   `SharedPlanComment.authorUserId`, `ShareEvent.actorUserId`,
 *   `ProductActivityEvent.userId`) relates to User with `onDelete: SetNull`,
 *   so it is re-owned only to preserve attribution.
 * - `CloudAccount`   `userId @unique`, `onDelete: Cascade` — transferred whole or
 *   not at all; workspace-level re-parenting would cross Core tenancy.
 * - `RealtimeEvent.ownerUserId` is a plain `Int?` with NO `@relation`/FK to
 *   User, unlike every other model here, so it is neither reached by
 *   FK-relation walking nor cascade-deleted. USER-scoped guest events are
 *   re-owned explicitly below so a guest's activity survives the upgrade.
 *
 * Out of scope (intentionally not re-owned): `UserInvite`, `UserVerifiedEmail`,
 * `UserTwoFactor`, and `MobileOAuthCode`. A desktop guest
 * (a `UserApiKey { source: GUEST }` bearer) cannot reach their row-creating
 * paths, but browser and mobile guests hold Better Auth sessions and can: a
 * guest can enable two-factor or run the mobile OAuth legs as itself. Those
 * rows describe the guest's own sign-in state, not work worth keeping, so
 * they are left to cascade away with the guest rather than re-owned onto the
 * real account.
 *
 * On collision the real user's row wins and the guest duplicate (plus its
 * descendants, via `onDelete: Cascade`) is deleted. Ordering is parent-first so
 * FK constraints hold, and every user-FK Cascade relation the guest can own is
 * re-owned BEFORE the guest `User` is deleted, so deleting the guest only
 * cascades guest-specific shell rows (device binding, link tickets, sessions).
 *
 * Retiring the guest is conditional, because deleting it is not always legal or
 * safe: billing accounts, bootstrap rows, ledger entries and pending proxy
 * receipts retain their original debtor through Restrict FKs. A guest that
 * kept its `CloudAccount` still owns live agentic-core state the cascade would
 * destroy. Either case tombstones instead.
 *
 * The merge is single-use per guest, enforced by the claim that opens it. That
 * matters because tombstoning leaves a row a second merge could still target.
 *
 * The guest's `UserApiKey` rows are the one exception: they are REVOKED
 * (deleted), not re-owned, because the raw guest bearer already crossed the wire
 * and must not remain a live credential for the real account after upgrade.
 */
export async function mergeGuestIntoUser(
  guestUserId: number,
  realUserId: number,
  tx: Prisma.TransactionClient,
): Promise<void> {
  if (guestUserId === realUserId) {
    return;
  }

  // Must precede the delete-safety reads below. `FOR UPDATE` conflicts with the
  // `FOR KEY SHARE` an inserting child takes, so a concurrent billing write
  // cannot land between those reads and the delete; the claim's own
  // `FOR NO KEY UPDATE` would not block it.
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM users WHERE id = ${guestUserId} FOR UPDATE`,
  );

  // Claim the guest: safety check and single-use gate in one write. Conditional
  // rather than read-then-check because a guest can hold several unconsumed
  // `DesktopOAuthCode` rows, so two exchanges can race — and a losing read
  // would go on to re-own a retained `CloudAccount` onto an unrelated user.
  // Same idiom as `GuestLinkTicket` / `DesktopOAuthCode` redemption.
  const claimed = await tx.user.updateMany({
    where: { id: guestUserId, isAnonymous: true, status: 'ACTIVE' },
    data: { status: 'INACTIVE' },
  });
  if (claimed.count !== 1) {
    throw new Error(
      'Refusing to merge: source user is not an unmerged anonymous guest',
    );
  }

  // UserOnboardingProfile — 1:1 on userId. If the real user already answered
  // the wizard, their answers win and the guest's are dropped: silently
  // overwriting an established account's settings from a throwaway guest
  // session is the worse failure. Otherwise re-own the guest's row so a
  // first-run answer survives sign-in.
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

  // OAuthLink — @@unique([userId, provider])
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

  // Workspace — @@unique([createdByUserId, clientLocalId]). Drop colliding guest
  // workspaces (cascades their worktrees + descendant telemetry), re-own rest.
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

  // Worktree — @@unique([workspaceId, createdByUserId, clientLocalId]).
  // Compute the real user's set BEFORE re-owning (guest worktrees still carry
  // the guest id here).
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

  // Worktree-scoped telemetry — no cross-user unique key (scoped by worktreeId),
  // so re-owning the surviving rows never collides. Update createdByUserId and,
  // where present, ownerUserId.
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
  // Re-owning `ownerUserId` regenerates the DB-derived `ownerScopeKey`, so
  // compute the POST-merge key to find collisions with the real user's rows.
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
  // No key rewrite: `ownerScopeKey` is a STORED generated column and follows
  // the `ownerUserId` change above on its own.

  // WorktreeSummary has only createdByUserId (no owner columns).
  await tx.worktreeSummary.updateMany({
    where: { createdByUserId: guestUserId },
    data: { createdByUserId: realUserId },
  });

  // Agent Ledger scopes follow the account, as telemetry does, and the mirror
  // remembers the merge. The desktop rebinds its guest-bound scopes after the
  // same confirmed merge; a push still naming the guest account is refused as
  // a stale binding.
  await moveLedgerScopesToMergedAccount(tx, guestUserId, realUserId);

  // Shared-authoring surfaces (Pipeline / CustomSkill / SkillCollection) relate
  // to User with `onDelete: Cascade` and have NO cross-user unique key, so
  // re-owning never collides. Without this the guest User delete below would
  // silently cascade-delete any guest-authored rows — data loss on the exact
  // "upgrade without losing your activity" flow guest mode advertises.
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

  // SharedPlan — @@unique([createdByUserId, clientLocalPlanId]); resolve
  // collisions (real user wins; guest duplicate + its cascade children dropped)
  // BEFORE re-owning the survivors.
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

  // Revision/comment authorship relates to User with `onDelete: SetNull`, so a
  // guest delete would blank the attribution rather than drop the row. Re-own
  // it anyway so the "saved by"/author attribution survives the upgrade.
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
  // Preserve actorIsGuest as the event-time historical snapshot while moving
  // the sender identity to the durable account before guest deletion.
  await tx.productActivityEvent.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  await tx.curatedPluginEvent.updateMany({
    where: { actorUserId: guestUserId },
    data: { actorUserId: realUserId },
  });

  // RealtimeEvent — FK-less owner column (`ownerUserId Int?`, no `@relation`), so
  // it is missed by the relation-based re-own above and not cascade-deleted.
  // Re-own USER-scoped guest events explicitly so a guest's realtime/feed/plan
  // activity is preserved rather than orphaned under the deleted guest id.
  await tx.realtimeEvent.updateMany({
    where: { ownerType: 'USER', ownerUserId: guestUserId },
    data: { ownerUserId: realUserId },
  });

  // TurnFeedback — @@unique([userId, clientUserMessageId]). A "signed-out"
  // desktop user is usually authenticated as a *guest* (`mintGuest()` issues a
  // `csk_` key), so the headline turn-feedback flow is rate-as-guest → sign in.
  // A bare `updateMany` (as `TranscriptTurn` uses) would explode on the unique
  // key the moment the same turn was rated under both identities, and anything
  // left owned by the guest is destroyed by the `tx.user.delete` below. Use the
  // delete-colliding-then-reown pattern (Workspace/Worktree precedent above):
  // on collision the real user's rating wins, and every non-colliding guest
  // rating survives.
  //
  // The comment ciphertext keeps decrypting across this rewrite because
  // `buildTurnFeedbackAad` binds the immutable `externalId` only, never
  // `userId`. Do not "improve" that AAD to include owner scope.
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

  // UserApiKey — the guest `csk_` bearer already crossed the wire and is stored
  // client-side. Re-owning it would leave a live, previously-exposed credential
  // for the real account indefinitely, so REVOKE (delete) guest-source keys
  // instead. This merge runs inside the OAuth exchange that just minted a fresh
  // real key for the client, so dropping the guest key does not lock anyone out.
  // (UserApiKey has no soft-revoke column; deletion is how revocation works —
  // see `revokeCurrentOAuthDesktopApiKey`.)
  await tx.userApiKey.deleteMany({
    where: { userId: guestUserId, source: 'GUEST' },
  });
  // Defensive: re-own any non-guest keys a guest shell somehow holds (none
  // expected — guests only ever mint GUEST keys) so nothing blocks the delete.
  await tx.userApiKey.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  // A delegation tree's budget and members follow its session tokens
  // (CAN-6297): debits and mints find them by the token's owner. Core session
  // ids are unique, so this never collides with the real account's trees.
  await tx.cloudDelegationTreeBudget.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });
  await tx.cloudDelegationTreeMember.updateMany({
    where: { userId: guestUserId },
    data: { userId: realUserId },
  });

  // CloudAccount — `userId @unique`, `onDelete: Cascade`, so an unhandled delete
  // would cascade away the guest's cloud tree and orphan its live agentic-core
  // sessions. Transfer is whole-account only: a workspace's sandbox and sessions
  // live inside its account's Core context account.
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
    // Descendants keep pointing at the same Core context account, so nothing
    // below needs rewriting. Billing-profile re-bind is REG-2780's.
    await tx.cloudAccount.update({
      where: { userId: guestUserId },
      data: { userId: realUserId },
    });
    guestRetainsCloudAccount = false;
  } else if (guestCloudAccount) {
    // Two Core context accounts cannot merge, so leave the guest's content
    // behind rather than destroy it. Retaining the row forces the tombstone
    // below, keeping the Core ids addressable for support and usage settlement.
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

  // Restrict-protected billing dependencies must retain their original debtor. The
  // retired daily credit drip granted ledger rows to guests with no `isAnonymous`
  // check, so an unconditional delete threw for any guest who had touched
  // billing — and the caller's fail-open turned that into a silent unmerged
  // sign-in. Those historical rows still exist.
  //
  // These rows are never re-owned: moving drip-granted credits would make guest
  // minting a credit-farming vector. Reading them point-in-time is sound only
  // because of the `FOR UPDATE` above.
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
    // Cascade clears the remaining shell rows; everything worth keeping was
    // re-owned above.
    await tx.user.delete({ where: { id: guestUserId } });
  } else {
    // Tombstone: keep the row so Restrict-protected rows keep an owner, strip
    // everything that makes the shell usable. Already `INACTIVE` from the
    // claim; `isAnonymous` stays true, and the guest's keys were revoked above.
    //
    // KNOWN RESIDUAL (REG-2780): the retained row still satisfies FKs, so a
    // write from a request that authenticated pre-merge lands on the tombstone
    // unmerged. Fixing it needs an active-user write fence on every guest
    // mutation path — wider than this service, and impossible on the delete
    // path. Accepted: one transaction wide, versus the whole merge failing as
    // it did before. Revisit with the tombstone TTL sweep.
    await tx.session.deleteMany({ where: { userId: guestUserId } });
    await tx.guestDevice.deleteMany({ where: { userId: guestUserId } });
    await tx.guestLinkTicket.deleteMany({
      where: { userId: guestUserId, consumedAt: null },
    });
    // `guestUserId` is `SetNull`, so only the tombstone has to clear these by
    // hand. Consumed rows keep their reference for audit.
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
