// ---------------------------------------------------------------------------
// Shared feed SQL helpers (CAN-373).
//
// The owner-scope predicate is used by both the keyset key query
// (`feed-query.ts`) and the agent-session aggregation (`feed-hydrate.ts`).
// Keeping a single definition here prevents the two raw-SQL paths from
// silently diverging.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../generated/client';
import {
  buildOwnerScopeFilter,
  type TelemetryRollupScope,
} from '@/lib/telemetry/telemetry-rollup';

// A table alias is interpolated into raw SQL via `Prisma.raw`, which performs
// no escaping. Every current caller passes a hard-coded literal, but this guard
// ensures a future caller cannot turn a user-derived value into a SQL injection
// vector: only plain SQL identifiers are accepted.
const SQL_ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Build an owner-scope SQL predicate for a given table alias, mirroring
 * `buildOwnerScopeFilter` but as raw SQL bound parameters. Only the one owner
 * id relevant to `ownerType` is referenced so the owner-prefixed feed indexes
 * are used.
 */
export function ownerPredicate(
  scope: TelemetryRollupScope,
  alias: string,
): Prisma.Sql {
  if (!SQL_ALIAS_PATTERN.test(alias)) {
    throw new Error(`Invalid SQL table alias: ${alias}`);
  }
  if (scope.kind === 'team-members') {
    // Team scope = the activity of that team's members: the union of
    // ORGANIZATION- and TEAM-shared records authored by any member. An empty
    // member list must match zero rows, not all rows.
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
    // Unreachable: `team-members` scopes are handled above, so
    // `buildOwnerScopeFilter` only returns the single-owner shape here. This
    // guard narrows the union so the exhaustive switch below type-checks.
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
