import { hasCanopyApiKeyBearer } from '@/lib/api-keys';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getCurrentSessionUser } from '@/lib/session-user';

export type FeedbackPrincipalResult =
  | { ok: true; user: CurrentCanopyApiUser }
  | { ok: false; status: 401 | 403 | 429; error: string };

const AUTHENTICATION_REQUIRED_ERROR = 'Authentication required';

export async function getCurrentFeedbackPrincipal(
  request: Request,
): Promise<FeedbackPrincipalResult> {
  if (hasCanopyApiKeyBearer(request)) {
    const apiKeyResult = await getCurrentCanopyApiUser(request);
    if (apiKeyResult.ok) {
      return apiKeyResult;
    }
    if (apiKeyResult.status !== 401) {
      return apiKeyResult;
    }
  }

  const gate = await getCurrentSessionUser(request);
  if (!gate.ok) {
    return { ok: false, status: 401, error: AUTHENTICATION_REQUIRED_ERROR };
  }

  const sessionUser = await getCanopyApiUserForWebSession(request, {
    sessionUser: gate.user,
  });
  if (sessionUser === null) {
    return { ok: false, status: 401, error: AUTHENTICATION_REQUIRED_ERROR };
  }

  return { ok: true, user: sessionUser };
}
