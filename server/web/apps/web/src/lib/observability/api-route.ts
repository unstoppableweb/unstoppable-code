import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { makeInstrumentedRoute } from './instrumented-route';

function makeApiRoute(
  scope: string,
  eventNamespace: string,
): ReturnType<typeof makeInstrumentedRoute> {
  return makeInstrumentedRoute({ scope, eventNamespace });
}

export const accountRoute = makeApiRoute('api/account', 'account');

export const adminRoute = makeApiRoute('api/admin', 'admin');

export const v1Route = makeApiRoute('api/v1', 'v1');

export const internalRoute = makeApiRoute('api/internal', 'internal');

export const mobileRoute = makeApiRoute('api/mobile', 'mobile');

export const webhookRoute = makeApiRoute('api/webhooks', 'webhook');

export const agenticCoreExternalRoute = makeApiRoute(
  'api/external/agentic-core',
  'external_agentic_core',
);

export const authRoute = makeApiRoute('api/auth', 'auth');

export const integrationsRoute = makeApiRoute(
  'api/integrations',
  'integrations',
);

const instrumentedCloudRoute = makeApiRoute('api/cloud', 'cloud');

export type CloudSurfaceUser = Pick<
  CurrentAccountUser,
  | 'externalId'
  | 'email'
  | 'name'
  | 'role'
  | 'organizationExternalIds'
  | 'personalOrganizationExternalId'
  | 'organizationTeamExternalIds'
>;

export interface CloudRouteOptions<
  Req extends Request,
  Args extends unknown[],
> {
  readonly surfaceUser?: (
    request: Req,
    ...args: Args
  ) => Promise<CloudSurfaceUser | Response>;
}

export async function cloudSurfaceRefusal(
  request: Request,
): Promise<Response | null> {
  const { getCurrentSessionUser } = await import('@/lib/session-user');
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  return cloudSurfaceDeploymentRefusal();
}

export async function cloudSurfaceDeploymentRefusal(): Promise<Response | null> {
  const { jsonError } = await import('@/lib/session-user');
  const { resolveCloudSurface } = await import('@/lib/feature-flags/cloud');

  const state = await resolveCloudSurface();
  if (state === 'available') return null;
  if (state === 'unconfigured') {
    return jsonError(501, 'capability_unavailable');
  }
  return jsonError(404, 'not found');
}

export const cloudRoute = <
  Req extends Request = Request,
  Args extends unknown[] = [],
>(
  endpoint: string,
  handler: (request: Req, ...args: Args) => Promise<Response>,
  options: CloudRouteOptions<Req, Args> = {},
): ((request: Req, ...args: Args) => Promise<Response>) =>
  instrumentedCloudRoute<Req, Args>(endpoint, async (request, ...args) => {
    let refusal: Response | null;
    if (options.surfaceUser === undefined)
      refusal = await cloudSurfaceRefusal(request);
    else {
      const user = await options.surfaceUser(request, ...args);
      refusal =
        user instanceof Response ? user : await cloudSurfaceDeploymentRefusal();
    }
    if (refusal !== null) return refusal;

    try {
      return await handler(request, ...args);
    } catch (error) {
      return cloudRouteFailureResponse(error, endpoint, request.method);
    }
  });

export async function cloudRouteFailureResponse(
  error: unknown,
  endpoint: string,
  method: string,
): Promise<Response> {
  const { CloudWorktreeError } =
    await import('@/lib/cloud/cloud-worktree-errors');
  if (error instanceof CloudWorktreeError) {
    const { cloudWorktreeErrorResponse } =
      await import('@/lib/cloud/cloud-worktree-responses');
    return cloudWorktreeErrorResponse(error);
  }
  const { CloudModelLockedError, CloudGuestModelSelectionError } =
    await import('@/lib/cloud/model-library-error');
  if (error instanceof CloudGuestModelSelectionError) {
    const { AUTH_GATE_ERRORS } = await import('@/lib/account-api-contracts');
    return Response.json(
      { error: AUTH_GATE_ERRORS.unauthorized },
      { status: 401 },
    );
  }
  if (error instanceof CloudModelLockedError)
    return Response.json(
      {
        error: {
          code: error.code,
          message: error.message,
          recovery: error.recovery,
        },
      },
      { status: 403 },
    );
  const { WorkOwnerRefusedError } =
    await import('@/lib/work-owner/verified-work-owner');
  if (error instanceof WorkOwnerRefusedError)
    return Response.json(
      { error: { code: error.code, message: error.message } },
      { status: error.status },
    );
  const { CoreApiError } = await import('@/lib/agentic-core/core-facade');
  if (!(error instanceof CoreApiError)) throw error;
  const { jsonError } = await import('@/lib/session-user');
  if (error.status >= 500) {
    const { loggerFor } = await import('@/lib/logger');
    loggerFor('api/cloud').error('cloud.core_upstream_failed', {
      endpoint,
      method,
      status: error.status,
      error,
    });
  }
  return jsonError(error.status, error.message);
}

export const publicRoute = makeApiRoute('api/public', 'public');

export const healthRoute = makeInstrumentedRoute({
  scope: 'api/public',
  eventNamespace: 'public',
  quietSuccessUnderMs: 1_000,
});
