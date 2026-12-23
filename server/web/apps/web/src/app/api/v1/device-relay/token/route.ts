/** Kind-specific authentication; credentials never fall back to another kind. */
import {
  DeviceRelayTokenRequestSchema,
  deviceKindOrDefault,
  type DeviceRelayLiveShareGrant,
  type DeviceRelayTokenErrorCode,
} from '@canopy/protocol/device-relay';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
} from '@/lib/canopy-api-auth';
import { readDeviceRelayConfig } from '@/lib/device-relay/config';
import { rememberRelayInstall } from '@/lib/device-relay/install-binding';
import {
  readDatabaseTimeMs,
  readDesktopMintTimeMs,
} from '@/lib/device-relay/revocations';
import { mintDeviceRelayToken } from '@/lib/device-relay/token';
import { liveShareGrantForMint } from '@/lib/live-share/live-share-relay';
import { checkRemoteControlAdmissionEntitlement } from '@/lib/remote-control-entitlement';
import { getCurrentSessionUser } from '@/lib/session-user';
import { isRemoteControlRequestOriginTrusted } from '@/lib/device-relay/request-origin';
import { v1Route } from '@/lib/observability/api-route';
import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';

export const dynamic = 'force-dynamic';
const MAX_REQUEST_BYTES = 1024;

function errorResponse(
  status: number,
  code: DeviceRelayTokenErrorCode,
  error: string,
): Response {
  return Response.json(
    { error, code },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

export const POST = v1Route(
  'device-relay/token',
  async (request: Request): Promise<Response> => {
    let body: unknown;
    try {
      body = JSON.parse(
        await readBoundedRequestText(request, MAX_REQUEST_BYTES),
      );
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError)
        return errorResponse(413, 'payload_too_large', error.message);
      if (error instanceof SyntaxError)
        return errorResponse(
          400,
          'invalid_request',
          'Request body must be valid JSON.',
        );
      throw error;
    }
    const parsed = DeviceRelayTokenRequestSchema.safeParse(body);
    if (!parsed.success || parsed.data.kind === 'hosted')
      return errorResponse(
        400,
        'invalid_request',
        'Invalid device token request.',
      );
    const { installId, liveShare, ...tokenRequest } = parsed.data;
    const kind = deviceKindOrDefault(tokenRequest);
    // Live share viewers are desktop only (CAN-10118, D23).
    if (liveShare !== undefined && kind !== 'desktop')
      return errorResponse(
        400,
        'invalid_request',
        'Invalid device token request.',
      );
    let userId: string;
    // Only a desktop request records its install ID; browser and mobile
    // requests ignore the field.
    let desktopUserId: number | null = null;
    let desktopApiKeyId: number | null = null;
    if (kind === 'desktop') {
      const result = await getCurrentCanopyApiUser(request);
      if (!result.ok)
        return errorResponse(result.status, 'unauthorized', result.error);
      if (isGuestPrincipal(result.user) || result.user.isServiceAccount)
        return errorResponse(
          403,
          'personal_account_required',
          'Log in with a personal account to connect devices.',
        );
      userId = result.user.externalId;
      desktopUserId = result.user.id;
      desktopApiKeyId = result.user.apiKeyId;
    } else {
      if (kind === 'browser' && !isRemoteControlRequestOriginTrusted(request))
        return errorResponse(
          403,
          'origin_mismatch',
          'The request origin does not match this deployment.',
        );
      const headers = new Headers(request.headers);
      if (kind === 'browser') {
        headers.delete('authorization');
      } else {
        // Better Auth sessions are allowed; an API key or cookie is never a
        // substitute for the mobile bearer credential.
        if (!/^Bearer \S+$/i.test(headers.get('authorization') ?? ''))
          return errorResponse(
            401,
            'unauthorized',
            'A session bearer is required.',
          );
        headers.delete('cookie');
      }
      const result = await getCurrentSessionUser(
        new Request(request.url, { headers }),
        { disableCookieCache: true, allowAnonymous: true },
      );
      if (!result.ok)
        return errorResponse(
          result.response.status,
          'unauthorized',
          'A valid personal session is required.',
        );
      if (result.user.isAnonymous)
        return errorResponse(
          403,
          'personal_account_required',
          'Log in with a personal account to connect devices.',
        );
      const entitlement = await checkRemoteControlAdmissionEntitlement(
        result.user,
      );
      if (entitlement === 'unavailable')
        return errorResponse(
          503,
          'entitlement_unavailable',
          'Remote control entitlement could not be checked.',
        );
      if (entitlement === 'denied')
        return errorResponse(
          403,
          'entitlement_denied',
          "Remote control isn't available for this account.",
        );
      userId = result.user.externalId;
    }
    const config = readDeviceRelayConfig();
    if (!config)
      return errorResponse(
        503,
        'device_relay_not_configured',
        'Device relay is not configured.',
      );
    // The database clock, the one revocations are stamped with (CAN-7468),
    // so the relay compares a token's mint time with a revocation on one clock.
    // A desktop key's time is read after rechecking the key, ordered against
    // its revoke, so a key revoked with its device can't mint past the cutoff.
    const readMintTime = (): Promise<number | null | 'busy'> =>
      desktopUserId !== null && desktopApiKeyId !== null
        ? readDesktopMintTimeMs(desktopUserId, desktopApiKeyId)
        : readDatabaseTimeMs();
    // A live-share token (CAN-10166) is minted only for the caller's own
    // live grant; liveShareGrantForMint reads the mint time before its last
    // grant check, so a grant removed meanwhile revokes the token.
    let now: number | null | 'busy';
    let liveGrant: DeviceRelayLiveShareGrant | undefined;
    if (liveShare === undefined) {
      now = await readMintTime();
    } else {
      const live =
        desktopUserId === null
          ? null
          : await liveShareGrantForMint(
              desktopUserId,
              liveShare.grantId,
              readMintTime,
            );
      if (live === null)
        return errorResponse(
          403,
          'live_share_unavailable',
          "This live collaboration isn't available.",
        );
      if ('refused' in live) {
        now = live.refused;
      } else {
        now = live.now;
        liveGrant = live.liveShare;
      }
    }
    if (now === null)
      return errorResponse(401, 'unauthorized', 'This key was revoked.');
    if (now === 'busy')
      return errorResponse(
        503,
        'busy',
        'Too many relay token requests for this account. Try again shortly.',
      );
    const minted =
      liveGrant === undefined
        ? mintDeviceRelayToken({ userId, ...tokenRequest, config, now })
        : mintDeviceRelayToken({
            userId,
            deviceId: tokenRequest.deviceId,
            liveShare: liveGrant,
            config,
            now,
          });
    // CAN-7214: join this install to its relay device for catalog presence.
    // Awaited so the mapping exists before the desktop connects; it never
    // throws, so it cannot fail the mint (losing presence beats losing the
    // relay connection). No separate timeout: authentication above already
    // depends on the same database.
    // A live-share mint names the viewer's device for one grant, not the
    // install's own relay device, so it never rebinds the install.
    if (
      desktopUserId !== null &&
      installId !== undefined &&
      liveGrant === undefined
    )
      await rememberRelayInstall(
        desktopUserId,
        installId,
        tokenRequest.deviceId,
      );
    return Response.json(minted, {
      headers: { 'cache-control': 'no-store' },
    });
  },
);
