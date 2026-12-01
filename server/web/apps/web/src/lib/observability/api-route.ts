// ---------------------------------------------------------------------------
// Per-family pass-through route wrappers for every `apps/web` API surface.
//
// Each binding is `makeInstrumentedRoute` with NO injected auth or serializer —
// "pass-through" mode: the route keeps its existing body and inline auth
// untouched, and the wrapper only adds a correlation id, request
// received/completed/failed logging (leveled by response status), and the
// uncaught-exception funnel. Wrapping a route is a purely additive change:
//
//   export const GET = accountRoute('profile', async (request) => { ...body... });
//
// The `endpoint` label (path relative to the family, e.g. `organizations/[orgId]`)
// is stamped on every emitted line; the HTTP method is logged separately, so a
// file's GET and POST can share the same label.
//
// External billing keeps its own richer wrapper (`withExternalBillingRoute`),
// which additionally owns auth + the typed `{ error: { code, message } }`
// envelope. New families that grow a typed error taxonomy can graduate the same
// way by passing `authenticate` / `serializeError` to `makeInstrumentedRoute`.
// ---------------------------------------------------------------------------

import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { makeInstrumentedRoute } from './instrumented-route';

/** Build a pass-through wrapper for one API family. */
function makeApiRoute(
  scope: string,
  eventNamespace: string,
): ReturnType<typeof makeInstrumentedRoute> {
  return makeInstrumentedRoute({ scope, eventNamespace });
}

/** `api/account/**` — session-authed user + organization routes. */
export const accountRoute = makeApiRoute('api/account', 'account');

/** `api/admin/**` — admin-authed console routes. */
export const adminRoute = makeApiRoute('api/admin', 'admin');

/**
 * `api/v1/**` — CSK-authed desktop/mobile client routes. The retired Portal
 * trees answer 410 through their catch-all tombstones (CAN-5986).
 */
export const v1Route = makeApiRoute('api/v1', 'v1');

/** `api/internal/**` — cron / internal-secret authed jobs. */
export const internalRoute = makeApiRoute('api/internal', 'internal');

/** `api/mobile/**` — unauthenticated, rate-limited mobile OAuth exchange. */
export const mobileRoute = makeApiRoute('api/mobile', 'mobile');

/** `api/webhooks/**` — signature-authed inbound webhooks (e.g. Stripe). */
export const webhookRoute = makeApiRoute('api/webhooks', 'webhook');

/** `api/external/agentic-core/**` — bearer-authed calls from Agentic Core. */
export const agenticCoreExternalRoute = makeApiRoute(
  'api/external/agentic-core',
  'external_agentic_core',
);

/** `api/auth/**` — Better Auth catch-all delegation. */
export const authRoute = makeApiRoute('api/auth', 'auth');

/** `api/integrations/**` — third-party install callbacks. */
export const integrationsRoute = makeApiRoute(
  'api/integrations',
  'integrations',
);

const instrumentedCloudRoute = makeApiRoute('api/cloud', 'cloud');

/** What the cloud family gate targets its rollout flag with. */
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
  /**
   * Resolves the gate's caller from this route's own credential instead of
   * the browser session cookie: the web core connection routes, which a
   * desktop also reaches with its key (CAN-5989). Returns the refusal to send
   * when there is no valid caller. The rollout checks are the same.
   */
  readonly surfaceUser?: (
    request: Req,
    ...args: Args
  ) => Promise<CloudSurfaceUser | Response>;
}

/**
 * The family gate every `/api/cloud/*` request passes, as the response it
 * refuses with or `null` when the cloud surface is open to this request. The
 * server-rendered first-screen reads apply the same gate.
 */
export async function cloudSurfaceRefusal(
  request: Request,
): Promise<Response | null> {
  const { getCurrentSessionUser } = await import('@/lib/session-user');
  const auth = await getCurrentSessionUser(request, {
    allowAnonymous: true,
  });
  if (!auth.ok) return auth.response;
  return cloudSurfaceRefusalFor(auth.user);
}

/** The cloud family gate's rollout checks, for a caller already resolved. */
export async function cloudSurfaceRefusalFor(
  user: CloudSurfaceUser,
): Promise<Response | null> {
  const { jsonError } = await import('@/lib/session-user');
  const { resolveCloudSurface } = await import('@/lib/feature-flags/cloud');

  // The chart-level kill switch (agenticCore.enabled → AGENTIC_CORE_ENABLED)
  // and the flag both 404, as before: Helm cannot un-mount the secret or drop
  // the AGENTIC_CORE_* extraEnv per feature, so the resolver's deployment
  // check is what makes the toggle close the surface. A runtime without the
  // Agentic Core connection settings (a self-host install, CAN-7958) answers
  // 501 `capability_unavailable` instead of 500ing on every call. That is the
  // steady state there, so it is not logged per request.
  const state = await resolveCloudSurface({
    externalId: user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
    organizationExternalIds: user.organizationExternalIds,
    personalOrganizationExternalId: user.personalOrganizationExternalId,
    organizationTeamExternalIds: user.organizationTeamExternalIds,
  });
  if (state === 'available') return null;
  if (state === 'unconfigured') {
    return jsonError(501, 'capability_unavailable');
  }
  return jsonError(404, 'not found');
}

/**
 * `api/cloud/**` — session-authed Cloud chat routes (agentic-core).
 *
 * The only family wrapper that gates as well as instruments: cloud is
 * dark-launched behind `canopy-cloud-agents`, so EVERY `/api/cloud/*` request
 * re-checks the flag here and 404s while it is off. Keeping the check in the
 * wrapper (rather than per route) means a new cloud route cannot ship un-gated.
 *
 * The session is resolved here purely to build the LaunchDarkly targeting
 * context; an auth failure short-circuits with the route's own response, which
 * is exactly what the handler would have returned, so flag-on behavior is
 * unchanged. Each handler re-resolves the session for its own user — one extra
 * session read per cloud request, the cost of leaving handler signatures alone.
 *
 * That short-circuit is why this call MUST pass `allowAnonymous: true`
 * (REG-2784). `getCurrentSessionUser` default-denies browser guests, and this
 * wrapper runs BEFORE the handler — so without the opt-in here every handler's
 * own opt-in is unreachable and a guest 401s on the entire cloud surface, which
 * is the one surface guests are scoped to. The gate that actually keeps guests
 * off everything else is the DEFAULT, applied at each non-cloud call site; this
 * family opts in as a whole because every route under it is cloud.
 *
 * Cloud MUTATIONS are deliberately opted in too, not just reads — a guest that
 * creates a workspace reaches `ensureAccount`, which provisions a Core context
 * account, a billing profile, and a sandbox template. That is intentional and
 * is gated by `canopy-web-browser-guests` alone: the flag is `false` in both
 * LaunchDarkly default modes and must stay closed until REG-2780 ships pooled
 * billing and quotas. A read/write split here was considered and rejected — it
 * is a guardrail REG-2780 deletes on arrival, and it would ship a half-built
 * guest surface in the meantime. Do not add one; keep the flag closed.
 *
 * It also owns the error mappings for the whole family: agentic-core sits
 * behind every cloud route, and a `CoreApiError` escaping a handler would
 * otherwise be rethrown by the pass-through wrapper and served as a generic
 * 500 — which is what clients read to decide whether to retry. Its status is
 * passed through instead, so an expired session stays a 404, an upstream rate
 * limit stays a 429, and a transient core failure stays a 5xx. Likewise any
 * route that executes in a repository chat's worktree can surface the
 * execution guard's typed refusal (`CloudWorktreeError`, REG-3022): it is
 * served as the nested cloud envelope with its contract status, allowlisted
 * details and `Retry-After`. Everything else still rethrows.
 *
 * The gate's dependencies are imported lazily (the pattern `session-user.ts`
 * already uses for `@/lib/auth`): every one of this module's ~200 consumers
 * would otherwise eagerly load Prisma, Better Auth, and the LaunchDarkly SDK
 * just to declare a wrapper it never calls.
 */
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
        user instanceof Response ? user : await cloudSurfaceRefusalFor(user);
    }
    if (refusal !== null) return refusal;

    try {
      return await handler(request, ...args);
    } catch (error) {
      return cloudRouteFailureResponse(error, endpoint, request.method);
    }
  });

/**
 * The answer `cloudRoute` serves for a failure its handler did not map (see
 * above); anything else is rethrown. The web core answers a route's service
 * failure through it too (CAN-6110).
 */
export async function cloudRouteFailureResponse(
  error: unknown,
  endpoint: string,
  method: string,
): Promise<Response> {
  const { CloudWorktreeError } =
    await import('@/lib/cloud/cloud-worktree-errors');
  if (error instanceof CloudWorktreeError) {
    // The same serializer the worktree routes' own error mapping uses.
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
    // The instrumented wrapper only sees the status once this returns a
    // response, so the upstream detail is logged here or nowhere.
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

/**
 * Public / unauthenticated routes and route handlers outside `api/` (health,
 * download, `.well-known`, badges, auth-complete, etc.).
 */
export const publicRoute = makeApiRoute('api/public', 'public');
