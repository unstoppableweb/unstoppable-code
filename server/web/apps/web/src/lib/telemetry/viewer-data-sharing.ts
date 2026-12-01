import type {
  ViewerDataSharingScopeStatus,
  ViewerDataSharingStatus,
} from '@canopy/protocol';
import { prisma } from '@/lib/prisma';
import {
  requireMembership,
  resolveProhibitedTelemetryScopesForOrganization,
} from '@/lib/teams/team-service';
import {
  organizationDataSharingOwner,
  PRESENT_TRANSCRIPT_BODY,
  recentDataSharingWindow,
} from './recent-data-sharing';

/** Recent positive row evidence, never a projection of desktop preferences. */
export async function getViewerDataSharingStatus(
  user: { id: number; externalId: string },
  orgExternalId: string,
): Promise<ViewerDataSharingStatus> {
  const { orgId } = await requireMembership(user.id, orgExternalId);
  const window = recentDataSharingWindow(new Date());
  const prohibited =
    await resolveProhibitedTelemetryScopesForOrganization(orgId);
  const shared = organizationDataSharingOwner(orgId);
  const privateOwner = { ownerType: 'USER' as const, ownerUserId: user.id };
  const privateWorkspace = { trackedBinding: { organizationId: orgId } };
  const privateWork = {
    ...privateOwner,
    worktree: { workspace: privateWorkspace },
  };
  const turnBase = { createdByUserId: user.id, startedAt: window };
  const planBase = { createdByUserId: user.id, createdAt: window };
  const summaryBase = { createdByUserId: user.id, summaryUpdatedAt: window };
  const summaryPresent = { summary: { not: null }, NOT: { summary: '' } };
  // Bounded existence probes select no content. Ownership/content ORs remain
  // separate AND groups, including for archive-only bodies.
  const [
    metadataShared,
    metadataPrivate,
    transcriptsShared,
    transcriptsPrivate,
    plansShared,
    plansPrivate,
    summariesShared,
    summariesPrivate,
  ] = await Promise.all([
    prisma.transcriptTurn.findFirst({
      where: { ...turnBase, AND: [shared] },
      select: { id: true },
    }),
    prisma.transcriptTurn.findFirst({
      where: { ...turnBase, AND: [privateWork] },
      select: { id: true },
    }),
    prisma.transcriptTurn.findFirst({
      where: { ...turnBase, AND: [shared, PRESENT_TRANSCRIPT_BODY] },
      select: { id: true },
    }),
    prisma.transcriptTurn.findFirst({
      where: { ...turnBase, AND: [privateWork, PRESENT_TRANSCRIPT_BODY] },
      select: { id: true },
    }),
    prisma.plan.findFirst({
      where: { ...planBase, AND: [shared] },
      select: { id: true },
    }),
    prisma.plan.findFirst({
      where: { ...planBase, AND: [privateWork] },
      select: { id: true },
    }),
    prisma.worktree.findFirst({
      where: { ...summaryBase, AND: [shared, summaryPresent] },
      select: { id: true },
    }),
    prisma.worktree.findFirst({
      where: {
        ...summaryBase,
        AND: [{ ...privateOwner, workspace: privateWorkspace }, summaryPresent],
      },
      select: { id: true },
    }),
  ]);
  function status(
    blocked: boolean,
    sharedRow: unknown,
    privateRow: unknown,
  ): ViewerDataSharingScopeStatus {
    return blocked
      ? 'prohibited'
      : sharedRow
        ? 'shared'
        : privateRow
          ? 'private'
          : 'unknown';
  }
  return {
    viewerUserId: user.externalId,
    scopes: {
      metadata: status(prohibited.metadata, metadataShared, metadataPrivate),
      plans: status(prohibited.plans, plansShared, plansPrivate),
      summaries: status(
        prohibited.summaries,
        summariesShared,
        summariesPrivate,
      ),
      transcripts: status(
        prohibited.transcripts,
        transcriptsShared,
        transcriptsPrivate,
      ),
    },
  };
}
