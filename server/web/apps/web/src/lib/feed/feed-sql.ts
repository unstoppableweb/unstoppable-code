import { Prisma } from '../../../generated/client';
import {
  buildOwnerScopeFilter,
  type TelemetryRollupScope,
} from '@/lib/telemetry/telemetry-rollup';

const SQL_ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function ownerPredicate(
  scope: TelemetryRollupScope,
  alias: string,
): Prisma.Sql {
  if (!SQL_ALIAS_PATTERN.test(alias)) {
    throw new Error(`Invalid SQL table alias: ${alias}`);
  }
  if (scope.kind === 'team-members') {
    if (scope.memberUserIds.length === 0) {
      return Prisma.sql`FALSE`;
    }
    const createdBy = Prisma.raw(`${alias}.created_by_user_id`);
    const ownerTypeCol = Prisma.raw(`${alias}.owner_type`);
    const orgIdCol = Prisma.raw(`${alias}.owner_organization_id`);
    const teamIdCol = Prisma.raw(`${alias}.owner_organization_team_id`);
    return Prisma.sql`${createdBy} IN (${Prisma.join([
      ...scope.memberUserIds,
    ])}) AND (
      (${ownerTypeCol} = 'ORGANIZATION' AND ${orgIdCol} = ${scope.ownerOrganizationId})
      OR (${ownerTypeCol} = 'TEAM' AND ${teamIdCol} = ${scope.ownerOrganizationTeamId})
    )`;
  }
  const filter = buildOwnerScopeFilter(scope);
  if (!('ownerType' in filter)) {
    return Prisma.sql`FALSE`;
  }
  const ownerType = Prisma.raw(`${alias}.owner_type`);
  switch (filter.ownerType) {
    case 'USER':
      return Prisma.sql`${ownerType} = 'USER' AND ${Prisma.raw(`${alias}.owner_user_id`)} = ${filter.ownerUserId ?? null}`;
    case 'TEAM':
      return Prisma.sql`${ownerType} = 'TEAM' AND ${Prisma.raw(`${alias}.owner_organization_team_id`)} = ${filter.ownerOrganizationTeamId ?? null}`;
    case 'ORGANIZATION':
      return Prisma.sql`${ownerType} = 'ORGANIZATION' AND ${Prisma.raw(`${alias}.owner_organization_id`)} = ${filter.ownerOrganizationId ?? null}`;
  }
}
