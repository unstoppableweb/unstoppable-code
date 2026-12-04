import 'server-only';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { buildApiUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { checkRemoteControlAdmissionEntitlement } from '@/lib/remote-control-entitlement';
import type { DeviceRelayTokenResponse } from '@canopy/protocol/device-relay';
import { readDeviceRelayConfig } from './config';
import { readDatabaseTimeMs } from './revocations';
import { mintDeviceRelayToken } from './token';

export type HostedRelayTokenResult =
  | { ok: true; token: DeviceRelayTokenResponse }
  | {
      ok: false;
      code:
        | 'personal_account_required'
        | 'entitlement_denied'
        | 'entitlement_unavailable'
        | 'device_relay_not_configured';
    };

export type HostedAdmissionFailureCode = Exclude<
  HostedRelayTokenResult,
  { ok: true }
>['code'];

/**
 * The account facts hosted admission needs. A full API user satisfies it; an
 * MCP tool context, which carries only IDs, loads it from the account row.
 */
export type HostedAdmissionUser = Parameters<
  typeof buildApiUserFeatureFlagContext
>[0] &
  Pick<
    CurrentCanopyApiUser,
    'id' | 'status' | 'isAnonymous' | 'isServiceAccount'
  > & { apiKeySource?: CurrentCanopyApiUser['apiKeySource'] };

/**
 * Account and entitlement checks for one hosted admission. Runs for
 * every tool call, including one that reuses a pooled session, and for every
 * mint. A downgrade never ends a call already admitted.
 */
export async function checkHostedRemoteControlAdmission(
  user: HostedAdmissionUser,
): Promise<HostedAdmissionFailureCode | null> {
  const refusal = await checkHostedRevocationAdmission(user);
  if (refusal) return refusal;
  const entitlement = await checkRemoteControlAdmissionEntitlement(user);
  if (entitlement !== 'allowed')
    return entitlement === 'denied'
      ? 'entitlement_denied'
      : 'entitlement_unavailable';
  if (!readDeviceRelayConfig()) return 'device_relay_not_configured';
  return null;
}

/**
 * Account checks for removing a computer from hosted agents. Unlike
 * admission it skips the entitlement: a lapsed plan must not leave the
 * computer trusting the hosted root it can no longer use.
 */
async function checkHostedRevocationAdmission(
  user: HostedAdmissionUser,
): Promise<HostedAdmissionFailureCode | null> {
  if (
    user.isAnonymous ||
    user.apiKeySource === 'GUEST' ||
    user.isServiceAccount ||
    user.status !== 'ACTIVE'
  )
    return 'personal_account_required';
  return null;
}

/**
 * Server-only mint; each call rechecks admission, including pooled clients.
 * A `revoke` mint, which only removes the hosted root, skips the entitlement.
 */
export async function mintHostedDeviceRelayToken(
  user: HostedAdmissionUser,
  deviceId: string,
  purpose: 'control' | 'revoke' = 'control',
): Promise<HostedRelayTokenResult> {
  const refusal =
    purpose === 'revoke'
      ? await checkHostedRevocationAdmission(user)
      : await checkHostedRemoteControlAdmission(user);
  if (refusal) return { ok: false, code: refusal };
  const config = readDeviceRelayConfig();
  if (!config) return { ok: false, code: 'device_relay_not_configured' };
  return {
    ok: true,
    token: mintDeviceRelayToken({
      userId: user.externalId,
      deviceId,
      kind: 'hosted',
      config,
      // The clock revocations are stamped with (CAN-7468).
      now: await readDatabaseTimeMs(),
    }),
  };
}
