import { adminRoute } from '@/lib/observability/api-route';
import {
  parseAdminBody,
  requireHostedOperationsAdminApi,
} from '@/lib/admin/route-support';
import {
  adminCloudRunAccountSchema,
  adminCloudRunLimitsBodySchema,
  adminCloudRunLimitsClearBodySchema,
  type AdminCloudRunAccount,
} from '@/lib/admin/cloud-runs-schemas';
import {
  clearAdminCloudRunLimits,
  getAdminCloudRunLimits,
  setAdminCloudRunLimits,
} from '@/lib/admin/cloud-runs-service';
import {
  cloudRunAdminErrorResponse,
  cloudRunAdminJson,
} from '@/lib/admin/cloud-runs-route-support';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ accountKind: string; accountId: string }>;
}

async function accountOf(
  params: RouteContext['params'],
): Promise<AdminCloudRunAccount | Response> {
  const { accountKind, accountId } = await params;
  const parsed = adminCloudRunAccountSchema.safeParse({
    kind: accountKind,
    id: accountId,
  });
  return parsed.success
    ? parsed.data
    : Response.json(
        { error: 'The account is a user or organization external id' },
        { status: 400 },
      );
}

/** An account's cloud run limits: defaults, override and what applies (CAN-6881). */
export const GET = adminRoute(
  'cloud/run-limits/[accountKind]/[accountId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const account = await accountOf(params);
    if (account instanceof Response) return account;
    try {
      return cloudRunAdminJson(await getAdminCloudRunLimits(account));
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);

/** Overrides the account's run limits; a null field puts its default back. */
export const PUT = adminRoute(
  'cloud/run-limits/[accountKind]/[accountId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const account = await accountOf(params);
    if (account instanceof Response) return account;
    const parsed = await parseAdminBody(request, adminCloudRunLimitsBodySchema);
    if (!parsed.ok) return parsed.response;
    try {
      return cloudRunAdminJson(
        await setAdminCloudRunLimits(account, parsed.data, auth.principal),
      );
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);

/** Drops the account's override, so every default applies again. */
export const DELETE = adminRoute(
  'cloud/run-limits/[accountKind]/[accountId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const account = await accountOf(params);
    if (account instanceof Response) return account;
    const parsed = await parseAdminBody(
      request,
      adminCloudRunLimitsClearBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return cloudRunAdminJson(
        await clearAdminCloudRunLimits(account, parsed.data, auth.principal),
      );
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);
