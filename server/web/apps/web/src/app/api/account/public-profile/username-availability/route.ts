import { accountRoute } from '@/lib/observability/api-route';
import type {
  UsernameAvailabilityResponse,
  UsernameUnavailableReason,
} from '@/lib/account-api-contracts';
import {
  checkUsernameAvailability,
  type UsernameAvailability,
} from '@/lib/profile/public-profile-settings-service';
import { getCurrentSessionUser } from '@/app/api/account/api-keys/_lib';

function toResponse(
  outcome: UsernameAvailability,
): UsernameAvailabilityResponse {
  if (outcome === 'available') {
    return { available: true };
  }
  let reason: UsernameUnavailableReason;
  if (outcome === 'taken') {
    reason = 'taken';
  } else if (outcome === 'reserved') {
    reason = 'reserved';
  } else {
    // 'length' | 'charset' | 'hyphen'
    reason = 'invalid';
  }
  return { available: false, reason };
}

export const GET = accountRoute(
  'public-profile/username-availability',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const username = new URL(request.url).searchParams.get('username') ?? '';
    const outcome = await checkUsernameAvailability(
      username,
      authResult.user.id,
    );
    return Response.json(toResponse(outcome));
  },
);
