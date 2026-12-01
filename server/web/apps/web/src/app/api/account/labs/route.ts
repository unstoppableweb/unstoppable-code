import { labsExperimentChoiceRequestSchema } from '@canopy/protocol/experiments';
import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import {
  AccountLabsExperimentNotListedError,
  listAccountLabs,
  setAccountLabsChoice,
} from '@/lib/experiments/account-labs';
import { ExperimentChoiceLimitError } from '@/lib/experiments/choices-service';

export const dynamic = 'force-dynamic';

// Account Labs: the experiments web lists, with this account's state. The
// choices are the same account choices desktop reads through
// `/api/v1/experiments/choices`.

export const GET = accountRoute(
  'labs',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    return Response.json(await listAccountLabs(authResult.user));
  },
);

export const PUT = accountRoute(
  'labs',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }
    const input = labsExperimentChoiceRequestSchema.safeParse(body);
    if (!input.success) {
      return jsonError(400, 'Send experimentId and enabled as a boolean');
    }

    try {
      return Response.json(
        await setAccountLabsChoice(authResult.user, input.data),
      );
    } catch (error) {
      if (error instanceof AccountLabsExperimentNotListedError) {
        return jsonError(404, error.message);
      }
      if (error instanceof ExperimentChoiceLimitError) {
        return jsonError(409, error.message);
      }
      throw error;
    }
  },
);
