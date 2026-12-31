import 'server-only';
import type {
  SharedArtifactPeople,
  SharedArtifactPeopleAddResult,
  SharedArtifactPeopleRemoveResult,
  SharedArtifactPerson,
  SharedArtifactPersonRefusal,
} from '@canopy/protocol/canopy-core';
import { SHARED_ARTIFACT_MAX_PEOPLE } from '@canopy/protocol/shared-artifacts';
import { Prisma } from '../../../generated/client';
import { normalizeEmailAddress } from '@/lib/email-validation';
import {
  acceptedProfiles,
  isOrganizationMember,
  lockOrganizationSettings,
  lookUpRecipient,
  organizationNameOf,
  returnInviteAttempt,
  sharerEmails,
  spendInviteAttempt,
  verifiedEmailsOf,
  type RecipientLookup,
} from '@/lib/live-share/live-share-people';
import { lockLiveShareOwner } from '@/lib/live-share/live-share-owner-lock';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  allowsOutsidePeople,
  isSharedArtifactManager,
  loadSharedArtifactViewer,
  sharedArtifactAccess,
  type SharedArtifactAccess,
  type SharedArtifactViewer,
} from '@/lib/shared-resources/shared-artifact-auth';
import { findActiveUserByVerifiedEmail } from '@/lib/verified-email-user';
import { sendSharedArtifactInviteEmail } from './people-email';
import {
  SharedArtifactError,
  isLiveRow,
  lockArtifactForWrite,
  lockArtifactRow,
  lockedActor,
  notFound,
  readArtifact,
  refused,
  type ArtifactRow,
  type SharedArtifactActor,
} from './service-core';

const log = loggerFor('shared-artifacts/people');

type Tx = Prisma.TransactionClient;
type PeopleClient = Pick<
  Tx,
  'sharedArtifactGrant' | 'sharedArtifactPendingInvite'
>;

const INVITER_SELECT = {
  invitedByUser: { select: { externalId: true, name: true } },
} as const;

async function peopleRows(artifactRowId: number, db: PeopleClient) {
  const [grants, invites] = await Promise.all([
    db.sharedArtifactGrant.findMany({
      where: { artifactId: artifactRowId },
      select: {
        externalId: true,
        recipientUserId: true,
        recipientEmail: true,
        acceptedAt: true,
        createdAt: true,
        lastNotifiedAt: true,
        ...INVITER_SELECT,
      },
    }),
    db.sharedArtifactPendingInvite.findMany({
      where: { artifactId: artifactRowId },
      select: {
        externalId: true,
        normalizedEmail: true,
        createdAt: true,
        lastNotifiedAt: true,
        ...INVITER_SELECT,
      },
    }),
  ]);
  return { grants, invites };
}

type PeopleRows = Awaited<ReturnType<typeof peopleRows>>;

function emailsOn(
  rows: PeopleRows,
): Map<string, { readonly personId: string; readonly notified: boolean }> {
  return new Map([
    ...rows.grants.map(
      (grant) =>
        [
          grant.recipientEmail,
          {
            personId: grant.externalId,
            notified: grant.lastNotifiedAt !== null,
          },
        ] as const,
    ),
    ...rows.invites.map(
      (invite) =>
        [
          invite.normalizedEmail,
          {
            personId: invite.externalId,
            notified: invite.lastNotifiedAt !== null,
          },
        ] as const,
    ),
  ]);
}

async function peopleOf(row: ArtifactRow): Promise<SharedArtifactPeople> {
  const rows = await peopleRows(row.id, prisma);
  const profiles = await acceptedProfiles(
    row.governingOrganizationId,
    rows.grants,
  );
  const inviter = (user: { externalId: string; name: string } | null) => ({
    userId: user?.externalId ?? null,
    name: user?.name ?? null,
  });
  const people: SharedArtifactPerson[] = [
    ...rows.grants.map((grant) => {
      const profile = profiles.get(grant.externalId);
      return {
        id: grant.externalId,
        email: grant.recipientEmail,
        addedAt: grant.createdAt.toISOString(),
        invitedBy: inviter(grant.invitedByUser),
        ...(profile === undefined ? {} : { profile }),
      };
    }),
    ...rows.invites.map((invite) => ({
      id: invite.externalId,
      email: invite.normalizedEmail,
      addedAt: invite.createdAt.toISOString(),
      invitedBy: inviter(invite.invitedByUser),
    })),
  ].sort(
    (left, right) =>
      left.addedAt.localeCompare(right.addedAt) ||
      left.id.localeCompare(right.id),
  );
  return { people, maxPeople: SHARED_ARTIFACT_MAX_PEOPLE };
}

async function managedArtifact(
  viewer: SharedArtifactViewer,
  artifactId: string,
): Promise<ArtifactRow> {
  const row = await readArtifact(prisma, artifactId);
  if (row === null || !isSharedArtifactManager(viewer, row)) throw notFound();
  return row;
}

export async function listSharedArtifactPeople(
  viewer: SharedArtifactViewer,
  artifactId: string,
): Promise<SharedArtifactPeople> {
  return peopleOf(await managedArtifact(viewer, artifactId));
}

interface Candidate {
  readonly entered: string;
  readonly email: string;
  readonly lookup: RecipientLookup;
}

interface Refusal {
  readonly email: string;
  readonly reason: SharedArtifactPersonRefusal;
}

interface Added {
  readonly personId: string;
  readonly email: string;
  readonly existingAccount: boolean;
  readonly emailedRecently: boolean;
  readonly attemptId: number;
}

export interface AddSharedArtifactPeopleOptions {
  readonly now?: () => Date;
}

export async function addSharedArtifactPeople(
  actor: SharedArtifactActor,
  params: { readonly artifactId: string; readonly emails: readonly string[] },
  options: AddSharedArtifactPeopleOptions = {},
): Promise<SharedArtifactPeopleAddResult> {
  const now = options.now?.() ?? new Date();
  const inviterUserId = actor.viewer.userId;
  const unlocked = await managedArtifact(actor.viewer, params.artifactId);
  if (unlocked.takenDownAt !== null) throw refused('takenDown');

  const refusals: Refusal[] = [];
  const own = await sharerEmails(inviterUserId);
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const raw of params.emails) {
    const entered = raw.trim();
    const email = normalizeEmailAddress(entered);
    if (email === null) {
      refusals.push({ email: entered, reason: 'invalid' });
      continue;
    }
    if (own.has(email)) {
      refusals.push({ email: entered, reason: 'self' });
      continue;
    }
    if (seen.has(email)) continue;
    seen.add(email);
    candidates.push({ entered, email, lookup: await lookUpRecipient(email) });
  }
  if (
    !allowsOutsidePeople(unlocked) &&
    candidates.some((candidate) => candidate.lookup.kind === 'failed')
  )
    throw new SharedArtifactError({
      kind: 'unavailable',
      message: "Couldn't check those addresses right now. Try again.",
    });

  const added = await prisma.$transaction(async (tx) => {
    await lockLiveShareOwner(tx, inviterUserId);
    const row = await lockArtifactForWrite(tx, params.artifactId, {
      actorUserId: inviterUserId,
    });
    const { viewer } = await lockedActor(tx, actor);
    if (row === null || !isSharedArtifactManager(viewer, row)) throw notFound();
    if (row.takenDownAt !== null) throw refused('takenDown');
    const governing = row.governingOrganizationId;
    const outsideAllowed = allowsOutsidePeople(row);
    const accountIds = candidates.flatMap((candidate) =>
      candidate.lookup.kind === 'account' ? [candidate.lookup.id] : [],
    );
    const members =
      governing === null || accountIds.length === 0
        ? new Set<number>()
        : new Set(
            // personal-org-memberships: authorization -- Only the artifact's governing organization, which is never Personal; membership decides whether a person is outside it.
            (
              await tx.organizationUser.findMany({
                where: {
                  organizationId: governing,
                  userId: { in: accountIds },
                },
                select: { userId: true },
              })
            ).map((membership) => membership.userId),
          );
    const rows = await peopleRows(row.id, tx);
    const onArtifact = emailsOn(rows);
    const grantedUsers = new Set(rows.grants.map((g) => g.recipientUserId));
    let count = rows.grants.length + rows.invites.length;
    const created: Added[] = [];
    const declined: Refusal[] = [];
    const refuse = (
      candidate: Candidate,
      reason: SharedArtifactPersonRefusal,
    ) => declined.push({ email: candidate.entered, reason });
    for (const candidate of candidates) {
      const { email, lookup } = candidate;
      const accountId = lookup.kind === 'account' ? lookup.id : null;
      const outside =
        governing !== null &&
        !(accountId !== null && members.has(accountId)) &&
        !outsideAllowed;
      const existing = onArtifact.get(email);
      if (existing !== undefined) {
        if (existing.notified || outside) continue;
        const resend = await spendInviteAttempt(tx, {
          inviterUserId,
          email,
          surface: 'SHARED_ARTIFACT',
          subjectId: row.externalId,
          now,
        });
        if (!resend.ok) {
          refuse(candidate, 'rateLimited');
          continue;
        }
        await markNotified(tx, row.id, existing.personId, now);
        onArtifact.set(email, { ...existing, notified: true });
        created.push({
          personId: existing.personId,
          email,
          existingAccount: accountId !== null,
          emailedRecently: false,
          attemptId: resend.attemptId,
        });
        continue;
      }
      if (outside) {
        refuse(candidate, 'outsideOrganization');
        continue;
      }
      if (count >= SHARED_ARTIFACT_MAX_PEOPLE) {
        refuse(candidate, 'limit');
        continue;
      }
      const attempt = await spendInviteAttempt(tx, {
        inviterUserId,
        email,
        surface: 'SHARED_ARTIFACT',
        subjectId: row.externalId,
        now,
      });
      if (!attempt.ok) {
        refuse(candidate, 'rateLimited');
        continue;
      }
      const personId =
        accountId !== null && !grantedUsers.has(accountId)
          ? (
              await tx.sharedArtifactGrant.create({
                data: {
                  artifactId: row.id,
                  recipientUserId: accountId,
                  recipientEmail: email,
                  invitedByUserId: inviterUserId,
                  lastNotifiedAt: now,
                },
                select: { externalId: true },
              })
            ).externalId
          : (
              await tx.sharedArtifactPendingInvite.create({
                data: {
                  artifactId: row.id,
                  normalizedEmail: email,
                  invitedByUserId: inviterUserId,
                  lastNotifiedAt: now,
                },
                select: { externalId: true },
              })
            ).externalId;
      if (accountId !== null) grantedUsers.add(accountId);
      onArtifact.set(email, { personId, notified: true });
      count += 1;
      created.push({
        personId,
        email,
        existingAccount: accountId !== null,
        emailedRecently: attempt.emailedRecently,
        attemptId: attempt.attemptId,
      });
    }
    return { created, declined };
  });

  await sendInviteEmails(actor.viewer, unlocked, added.created);
  return {
    ...(await peopleOf(unlocked)),
    refused: [...refusals, ...added.declined],
  };
}

async function markNotified(
  db: Pick<Tx, 'sharedArtifactGrant' | 'sharedArtifactPendingInvite'>,
  artifactRowId: number,
  personId: string,
  at: Date | null,
): Promise<void> {
  const where = { artifactId: artifactRowId, externalId: personId };
  const data = { lastNotifiedAt: at };
  await db.sharedArtifactGrant.updateMany({ where, data });
  await db.sharedArtifactPendingInvite.updateMany({ where, data });
}

async function markNotSent(
  inviterUserId: number,
  row: ArtifactRow,
  person: Added,
): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      await lockLiveShareOwner(tx, inviterUserId);
      await returnInviteAttempt(tx, person.attemptId);
      await markNotified(tx, row.id, person.personId, null);
    });
  } catch (error: unknown) {
    log.warn('Shared artifact invite email failure not recorded', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

async function sendInviteEmails(
  inviter: SharedArtifactViewer,
  row: ArtifactRow,
  added: readonly Added[],
): Promise<void> {
  const due = added.filter((person) => !person.emailedRecently);
  if (due.length === 0) return;
  const unsent = new Set(due);
  try {
    const [account, organizationName] = await Promise.all([
      prisma.user.findUnique({
        where: { id: inviter.userId },
        select: { email: true },
      }),
      organizationNameOf(row.governingOrganizationId),
    ]);
    if (account !== null)
      await Promise.all(
        due.map((person) =>
          sendSharedArtifactInviteEmail({
            email: person.email,
            personId: person.personId,
            artifactExternalId: row.externalId,
            inviterName: inviter.name.trim() || account.email,
            inviterEmail: account.email,
            artifactTitle: row.title,
            organizationName,
            existingAccount: person.existingAccount,
          }).then(
            () => unsent.delete(person),
            (error: unknown) => {
              log.warn('Shared artifact invite email failed', {
                errorName: error instanceof Error ? error.name : typeof error,
              });
            },
          ),
        ),
      );
  } catch (error: unknown) {
    log.warn('Shared artifact invite emails failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
  for (const person of unsent) await markNotSent(inviter.userId, row, person);
}

function opensAsPerson(access: SharedArtifactAccess | null): boolean {
  return (
    access !== null && access.view && !access.publicOnly && !access.platformOnly
  );
}

export async function removeSharedArtifactPerson(
  actor: SharedArtifactActor,
  params: { readonly artifactId: string; readonly personId: string },
  now: Date = new Date(),
): Promise<SharedArtifactPeopleRemoveResult> {
  const unlocked = await managedArtifact(actor.viewer, params.artifactId);
  const removed = await prisma.$transaction(async (tx) => {
    const row = await lockArtifactForWrite(tx, params.artifactId, {
      actorUserId: actor.viewer.userId,
    });
    const { viewer } = await lockedActor(tx, actor);
    if (row === null || !isSharedArtifactManager(viewer, row)) throw notFound();
    const where = { artifactId: row.id, externalId: params.personId };
    const holder = await tx.sharedArtifactGrant.findFirst({
      where,
      select: { recipientUserId: true },
    });
    const grants = await tx.sharedArtifactGrant.deleteMany({ where });
    const invites = await tx.sharedArtifactPendingInvite.deleteMany({ where });
    if (holder !== null && grants.count > 0 && isLiveRow(row)) {
      const [after, person] = await Promise.all([
        readArtifact(tx, params.artifactId),
        loadSharedArtifactViewer(holder.recipientUserId, tx),
      ]);
      const access =
        after === null || person === null
          ? null
          : sharedArtifactAccess(person, after);
      if (!opensAsPerson(access))
        await tx.sharedArtifactLiveViewerSession.updateMany({
          where: {
            artifactId: row.id,
            viewerUserId: holder.recipientUserId,
            endedAt: null,
          },
          data: { endedAt: now },
        });
    }
    return grants.count + invites.count > 0;
  });
  return { ...(await peopleOf(unlocked)), removed };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

export async function claimPendingSharedArtifactInvites(
  userId: number,
): Promise<number> {
  const emails = await verifiedEmailsOf(userId);
  if (emails.length === 0) return 0;
  const held = await prisma.sharedArtifactGrant.findMany({
    where: { recipientUserId: userId },
    select: { artifactId: true },
  });
  const invites = await prisma.sharedArtifactPendingInvite.findMany({
    where: {
      normalizedEmail: { in: emails },
      artifactId: { notIn: held.map(({ artifactId }) => artifactId) },
    },
    select: {
      id: true,
      externalId: true,
      artifactId: true,
      normalizedEmail: true,
      invitedByUserId: true,
      createdAt: true,
    },
    orderBy: { id: 'asc' },
  });
  let claimed = 0;
  for (const invite of invites) {
    const emailOwner = await findActiveUserByVerifiedEmail(
      invite.normalizedEmail,
    );
    if (emailOwner?.id !== userId) continue;
    const claim = prisma.$transaction(async (tx) => {
      const before = await tx.sharedArtifact.findUnique({
        where: { id: invite.artifactId },
        select: { governingOrganizationId: true },
      });
      if (before === null) return false;
      if (before.governingOrganizationId !== null)
        await lockOrganizationSettings(tx, before.governingOrganizationId);
      await lockArtifactRow(tx, invite.artifactId);
      const artifact = await tx.sharedArtifact.findUnique({
        where: { id: invite.artifactId },
        select: {
          ownerType: true,
          ownerUserId: true,
          governingOrganizationId: true,
          governingOrganization: {
            select: {
              deletedAt: true,
              config: { select: { allowPublicArtifactSharing: true } },
            },
          },
        },
      });
      if (
        artifact === null ||
        artifact.governingOrganizationId !== before.governingOrganizationId ||
        (artifact.ownerType === 'USER' && artifact.ownerUserId === userId)
      )
        return false;
      const organizationId = artifact.governingOrganizationId;
      if (
        organizationId !== null &&
        artifact.governingOrganization?.config?.allowPublicArtifactSharing !==
          true &&
        !(await isOrganizationMember(organizationId, userId, tx))
      )
        return false;
      const grant = await tx.sharedArtifactGrant.findFirst({
        where: { artifactId: invite.artifactId, recipientUserId: userId },
        select: { id: true },
      });
      if (grant !== null) return false;
      const current = await tx.sharedArtifactPendingInvite.findUnique({
        where: { id: invite.id },
        select: { lastNotifiedAt: true },
      });
      if (current === null) return false;
      const removed = await tx.sharedArtifactPendingInvite.deleteMany({
        where: { id: invite.id },
      });
      if (removed.count !== 1) return false;
      await tx.sharedArtifactGrant.create({
        data: {
          externalId: invite.externalId,
          artifactId: invite.artifactId,
          recipientUserId: userId,
          recipientEmail: invite.normalizedEmail,
          invitedByUserId: invite.invitedByUserId,
          createdAt: invite.createdAt,
          lastNotifiedAt: current.lastNotifiedAt,
        },
        select: { id: true },
      });
      return true;
    });
    const done = await claim.catch((error: unknown) => {
      if (isUniqueViolation(error)) return false;
      throw error;
    });
    if (done) claimed += 1;
  }
  return claimed;
}

export async function claimPendingSharedArtifactInvitesBestEffort(
  userId: string | number,
): Promise<void> {
  const id = Number(userId);
  if (!Number.isInteger(id)) return;
  try {
    await claimPendingSharedArtifactInvites(id);
  } catch (error) {
    log.warn('Pending shared artifact invite claim failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

export async function acceptSharedArtifactGrant(
  viewer: SharedArtifactViewer,
  row: ArtifactRow,
  access: SharedArtifactAccess,
): Promise<void> {
  if (
    !access.granted ||
    !row.peopleGrants.some(
      (grant) =>
        grant.recipientUserId === viewer.userId && grant.acceptedAt === null,
    )
  )
    return;
  try {
    await prisma.$executeRaw`
      UPDATE "shared_artifact_grants"
      SET "accepted_at" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE "artifact_id" = ${row.id}
        AND "recipient_user_id" = ${viewer.userId}
        AND "accepted_at" IS NULL`;
  } catch (error: unknown) {
    log.warn('Shared artifact grant acceptance failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}
