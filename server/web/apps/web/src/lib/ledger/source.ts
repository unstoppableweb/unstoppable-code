import type { LedgerMirrorSource } from '@canopy/protocol/ledger-sync';

const UNNAMED_TEAMMATE = 'Unknown member';

export function ownDeviceSource(scope: {
  readonly writerDeviceId: string;
  readonly deviceLabel: string;
}): LedgerMirrorSource {
  return {
    kind: 'mine',
    deviceId: scope.writerDeviceId,
    deviceLabel: scope.deviceLabel,
  };
}

export function teammateSource(
  teammate: { readonly name: string },
  organization: { readonly externalId: string; readonly name: string },
): LedgerMirrorSource {
  const name = teammate.name.trim();
  return {
    kind: 'teammate',
    teammateName: name.length > 0 ? name : UNNAMED_TEAMMATE,
    organizationId: organization.externalId,
    organizationName: organization.name,
  };
}
