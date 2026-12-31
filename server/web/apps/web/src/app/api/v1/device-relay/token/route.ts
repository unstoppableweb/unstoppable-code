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
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { phoneSessionUser } from '@/lib/device-relay/phone-session';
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
    if (liveShare !== undefined && kind === 'browser')
      return errorResponse(
        400,
        'invalid_request',
        'Invalid device token request.',
      );
    let userId: string;
    let viewerUserId: number | null = null;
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
      viewerUserId = result.user.id;
    } else {
      if (kind === 'browser' && !isRemoteControlRequestOriginTrusted(request))
        return errorResponse(
          403,
          'origin_mismatch',
          'The request origin does not match this deployment.',
        );
      let sessionUser: CurrentAccountUser;
      if (kind === 'browser') {
        const headers = new Headers(request.headers);
        headers.delete('authorization');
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
        sessionUser = result.user;
      } else {
        const result = await phoneSessionUser(request);
        if (!result.ok)
          return result.reason === 'anonymous'
            ? errorResponse(
                result.status,
                'personal_account_required',
                'Log in with a personal account to connect devices.',
              )
            : errorResponse(
                result.status,
                'unauthorized',
                result.reason === 'bearer_required'
                  ? 'A session bearer is required.'
                  : 'A valid personal session is required.',
              );
        sessionUser = result.user;
      }
      const entitlement =
        liveShare === undefined
          ? await checkRemoteControlAdmissionEntitlement(sessionUser)
          : 'allowed';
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
      userId = sessionUser.externalId;
      if (kind === 'mobile') viewerUserId = sessionUser.id;
    }
    const config = readDeviceRelayConfig();
    if (!config)
      return errorResponse(
        503,
        'device_relay_not_configured',
        'Device relay is not configured.',
      );
    const readMintTime = (): Promise<number | null | 'busy'> =>
      desktopUserId !== null && desktopApiKeyId !== null
        ? readDesktopMintTimeMs(desktopUserId, desktopApiKeyId)
        : readDatabaseTimeMs();
    let now: number | null | 'busy';
    let liveGrant: DeviceRelayLiveShareGrant | undefined;
    if (liveShare === undefined) {
      now = await readMintTime();
    } else {
      const live =
        viewerUserId === null
          ? null
          : await liveShareGrantForMint(
              viewerUserId,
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
