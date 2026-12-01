import type { LedgerMirrorSource } from '@canopy/protocol/ledger-sync';

/*
 * Where a mirrored entry was written, as a reader sees it: one of their own
 * devices, or a teammate in an organization that admits the reader.
 */

/** An account with no name reads as the team pages label one. */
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
