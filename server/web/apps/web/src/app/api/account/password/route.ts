import { accountRoute } from '@/lib/observability/api-route';
import {
  PASSWORD_COMPROMISED_CODE,
  PASSWORD_COMPROMISED_ERROR,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  SET_PASSWORD_ERROR,
  type SetPasswordRequest,
  type SetPasswordResponse,
} from '@/lib/account-api-contracts';
import { setAccountPassword } from '@/lib/account/password-service';
import { isEmailPasswordAuthEnabledForBrowserUser } from '@/lib/feature-flags/email-password-auth';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';

function isSetPasswordRequest(value: unknown): value is SetPasswordRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    'newPassword' in value &&
    typeof value.newPassword === 'string'
  );
}

export const POST = accountRoute(
  'password',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);

    if (!authResult.ok) {
      return authResult.response;
    }

    if (!(await isEmailPasswordAuthEnabledForBrowserUser(authResult.user))) {
      return jsonError(404, 'Not found');
    }

    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return jsonError(400, SET_PASSWORD_ERROR);
    }

    if (
      !isSetPasswordRequest(body) ||
      body.newPassword.length < PASSWORD_MIN_LENGTH ||
      body.newPassword.length > PASSWORD_MAX_LENGTH
    ) {
      return jsonError(400, SET_PASSWORD_ERROR);
    }

    const result = await setAccountPassword({
      newPassword: body.newPassword,
      headers: request.headers,
    });

    if (result.status === 'invalid') {
      // A structured `code` lets shared settings copy name the breach case.
      if (result.error === PASSWORD_COMPROMISED_CODE) {
        return Response.json(
          {
            error: PASSWORD_COMPROMISED_ERROR,
            code: PASSWORD_COMPROMISED_CODE,
          },
          { status: 400 },
        );
      }
      return jsonError(400, result.error);
    }

    return Response.json({ ok: true } satisfies SetPasswordResponse);
  },
);
