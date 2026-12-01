import {
  labsExperimentChoiceBodySchema,
  LABS_EXPERIMENTS_VERSION_HEADER,
  isLabsExperimentId,
} from '@canopy/protocol/experiments';
import { v1Route } from '@/lib/observability/api-route';
import { setExperimentChoice } from '@/lib/experiments/choices-service';
import {
  experimentPrincipal,
  experimentResponse,
} from '@/lib/experiments/http';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';

export const PUT = v1Route(
  'experiments/choices/[experimentId]',
  async (
    request: Request,
    context: { params: Promise<{ experimentId: string }> },
  ): Promise<Response> => {
    const userId = await experimentPrincipal(request);
    if (userId instanceof Response) return userId;
    const { experimentId } = await context.params;
    if (!isLabsExperimentId(experimentId))
      return Response.json(
        { error: 'Invalid experiment id', code: 'invalid_request' },
        { status: 400 },
      );
    let body: unknown;
    try {
      body = JSON.parse(await readBoundedRequestText(request, 1024));
    } catch (error) {
      return Response.json(
        {
          error: 'Invalid request body',
          code:
            error instanceof RequestBodyTooLargeError
              ? 'body_too_large'
              : 'invalid_request',
        },
        { status: error instanceof RequestBodyTooLargeError ? 413 : 400 },
      );
    }
    const parsed = labsExperimentChoiceBodySchema.safeParse(body);
    if (!parsed.success)
      return Response.json(
        { error: 'Invalid request body', code: 'invalid_request' },
        { status: 400 },
      );
    return experimentResponse(() =>
      setExperimentChoice(
        userId,
        experimentId,
        parsed.data.enabled,
        request.headers.get(LABS_EXPERIMENTS_VERSION_HEADER) === '2',
      ),
    );
  },
);
