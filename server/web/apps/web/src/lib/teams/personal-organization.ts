import { randomUUID } from 'node:crypto';
import { Prisma } from '../../../generated/client';
import { TeamServiceError } from './team-permissions';

export const VISIBLE_ORGANIZATION_WHERE = {
  personalOwnerUserId: null,
  deletedAt: null,
} satisfies Prisma.OrganizationWhereInput;

export function visibleMembershipWhere(
  userId: number,
): Prisma.OrganizationUserWhereInput {
  return { userId, organization: VISIBLE_ORGANIZATION_WHERE };
}

/** The alias is mandatory and validated before it becomes an SQL identifier. */
export function visibleOrganizationSql(alias: string): Prisma.Sql {
  if (!/^[a-z][a-z0-9_]*$/i.test(alias)) throw new Error('Invalid SQL alias');
  return Prisma.sql`${Prisma.raw(alias)}.personal_owner_user_id IS NULL AND ${Prisma.raw(alias)}.deleted_at IS NULL`;
}

export function isPersonalOrganization(org: {
  personalOwnerUserId?: number | null;
}): boolean {
  return org.personalOwnerUserId != null;
}

export function assertNotPersonalOrganization(org: {
  personalOwnerUserId?: number | null;
}): void {
  if (isPersonalOrganization(org)) {
    throw new TeamServiceError(404, 'Organization not found');
  }
}

export async function requireNonPersonalOrganization(
  organizationId: number,
  suppliedClient?: Pick<Prisma.TransactionClient, 'organization'>,
): Promise<void> {
  const client = suppliedClient ?? (await import('@/lib/prisma')).prisma;
  const org = await client.organization.findUnique({
    where: { id: organizationId },
    select: { personalOwnerUserId: true, deletedAt: true },
  });
  if (!org || org.deletedAt != null) {
    throw new TeamServiceError(404, 'Organization not found');
  }
  assertNotPersonalOrganization(org);
}

/** Database-controlled failsafe: enabled by default; disabling it pauses creation. */
export async function personalOrganizationCreationEnabled(
  suppliedClient?: Pick<Prisma.TransactionClient, '$queryRaw'>,
): Promise<boolean> {
  const client = suppliedClient ?? (await import('@/lib/prisma')).prisma;
  const rows = await client.$queryRaw<{ enabled: boolean }[]>`
    SELECT enabled FROM personal_organization_rollout WHERE id = 1
  `;
  return rows[0]?.enabled === true;
}

type EligibleUser = {
  id: number;
  isAnonymous: boolean;
  isServiceAccount: boolean;
};
type PersonalIdentity = { id: number; externalId: string };

/**
 * A caller-owned transaction is never restarted or recovered after an error.
 * Locking the user serializes lifecycle and backfill; ON CONFLICT handles other
 * creators without aborting the transaction. Invalid tombstones fail explicitly.
 */
export async function ensurePersonalOrganization(
  user: EligibleUser,
  tx?: Prisma.TransactionClient,
): Promise<PersonalIdentity | null> {
  if (user.isAnonymous || user.isServiceAccount) return null;
  const client = tx ?? (await import('@/lib/prisma')).prisma;
  const existing = await client.organization.findUnique({
    where: { personalOwnerUserId: user.id },
    select: {
      id: true,
      externalId: true,
      deletedAt: true,
      users: { select: { userId: true, role: true } },
    },
  });
  if (existing) {
    if (
      existing.deletedAt !== null ||
      existing.users.some((m) => m.userId !== user.id || m.role !== 'OWNER')
    ) {
      throw new Error(
        'Invalid personal organization; operator repair required',
      );
    }
    if (existing.users.length === 1)
      return { id: existing.id, externalId: existing.externalId };
  }
  if (!(await personalOrganizationCreationEnabled(client))) return null;
  const provision = async (
    transaction: Prisma.TransactionClient,
  ): Promise<PersonalIdentity | null> => {
    await transaction.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
    const owner = await transaction.user.findUnique({
      where: { id: user.id },
      select: { isAnonymous: true, isServiceAccount: true },
    });
    if (!owner || owner.isAnonymous || owner.isServiceAccount) return null;
    const now = new Date();
    await transaction.$executeRaw`
      INSERT INTO organizations (external_id, name, personal_owner_user_id, created_at, updated_at, trial_ends_at)
      VALUES (${randomUUID()}::uuid, 'Personal', ${user.id}, ${now}, ${now}, ${now})
      ON CONFLICT (personal_owner_user_id) DO NOTHING
    `;
    const org = await transaction.organization.findUniqueOrThrow({
      where: { personalOwnerUserId: user.id },
      select: { id: true, externalId: true, deletedAt: true },
    });
    if (org.deletedAt != null)
      throw new Error(
        'Personal organization is deleted; operator repair required',
      );
    await transaction.$executeRaw`
      INSERT INTO organization_users (organization_id, user_id, role, created_at)
      VALUES (${org.id}, ${user.id}, 'OWNER', ${now})
      ON CONFLICT (organization_id, user_id) DO NOTHING
    `;
    return { id: org.id, externalId: org.externalId };
  };
  if (tx) return provision(tx);
  return (await import('@/lib/prisma')).prisma.$transaction(provision);
}
