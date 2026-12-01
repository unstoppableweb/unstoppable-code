import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import type { ResolvedMembership } from './team-service';

/** Membership must be resolved against an active organization before calling. */
export function resolveOrgTelemetryScope(
  membership: Pick<ResolvedMembership, 'orgId' | 'personalOwnerUserId'>,
): TelemetryRollupScope {
  return membership.personalOwnerUserId != null
    ? {
        kind: 'owner',
        ownerType: 'USER',
        ownerUserId: membership.personalOwnerUserId,
      }
    : {
        kind: 'owner',
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: membership.orgId,
      };
}
