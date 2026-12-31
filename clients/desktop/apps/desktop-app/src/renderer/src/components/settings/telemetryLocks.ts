import type {
  CanopyCloudAccountPublicState,
  TelemetryScopeKey,
  WorkspaceContext,
} from '@canopy/desktop-shared/types';
import { TELEMETRY_SHARING_SCOPES } from '@canopy/desktop-shared/types';
import {
  enforcedValueForScope,
  resolveTelemetryEnforcementByOrganization,
} from '@canopy/desktop-shared/lib/telemetry-enforcement';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';

export type TelemetryLockValue = 'organization' | 'off';

export type TelemetryLockMap = Record<
  TelemetryScopeKey,
  TelemetryLockValue | null
>;

export const NO_LOCKS: TelemetryLockMap = {
  transcripts: null,
  plans: null,
  metadata: null,
  summaries: null,
};

export interface TelemetryLockState {
  locked: TelemetryLockMap;
  lockTooltip: string | undefined;
  blockedTooltip: string | undefined;
  organizationName: string | undefined;
}

export function resolveTelemetryLocks(
  account: CanopyCloudAccountPublicState | null,
  context: WorkspaceContext,
): TelemetryLockState {
  if (context.kind !== 'organization') {
    return {
      locked: { ...NO_LOCKS },
      lockTooltip: undefined,
      blockedTooltip: undefined,
      organizationName: undefined,
    };
  }
  const organizationId = normalizeUuid(context.organizationId);
  const entry = organizationId
    ? resolveTelemetryEnforcementByOrganization(account).get(organizationId)
    : undefined;
  if (!entry) {
    return {
      locked: { ...NO_LOCKS },
      lockTooltip: undefined,
      blockedTooltip: undefined,
      organizationName: undefined,
    };
  }

  const locked: TelemetryLockMap = { ...NO_LOCKS };
  for (const scope of TELEMETRY_SHARING_SCOPES) {
    const pinned = enforcedValueForScope(entry.enforcement, scope);
    if (pinned === 'organization' || pinned === 'off') {
      locked[scope] = pinned;
    }
  }

  const requires = TELEMETRY_SHARING_SCOPES.some(
    (scope) => locked[scope] === 'organization',
  );
  const prohibits = TELEMETRY_SHARING_SCOPES.some(
    (scope) => locked[scope] === 'off',
  );
  const name = entry.organizationName;

  return {
    locked,
    lockTooltip: requires
      ? `Managed by ${name}. Contact an admin to change.`
      : undefined,
    blockedTooltip: prohibits
      ? `Blocked by ${name}. Its work stays on your machine.`
      : undefined,
    organizationName: requires || prohibits ? name : undefined,
  };
}
