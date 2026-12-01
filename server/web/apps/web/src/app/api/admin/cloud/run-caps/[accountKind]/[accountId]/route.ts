import { adminRoute } from '@/lib/observability/api-route';
import {
  parseAdminBody,
  requireHostedOperationsAdminApi,
} from '@/lib/admin/route-support';
import {
  adminCloudRunAccountSchema,
  adminCloudRunCapBodySchema,
  adminCloudRunCapClearBodySchema,
  type AdminCloudRunAccount,
} from '@/lib/admin/cloud-runs-schemas';
import {
  clearAdminCloudRunCap,
  getAdminCloudRunCap,
  setAdminCloudRunCap,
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

/** An account's admitted cloud run cap: default, override and usage (CAN-6377). */
export const GET = adminRoute(
  'cloud/run-caps/[accountKind]/[accountId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const account = await accountOf(params);
    if (account instanceof Response) return account;
    try {
      return cloudRunAdminJson(await getAdminCloudRunCap(account));
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);

/** Overrides the account's cap and admits its waiting runs up to it. */
export const PUT = adminRoute(
  'cloud/run-caps/[accountKind]/[accountId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const account = await accountOf(params);
    if (account instanceof Response) return account;
    const parsed = await parseAdminBody(request, adminCloudRunCapBodySchema);
    if (!parsed.ok) return parsed.response;
    try {
      return cloudRunAdminJson(
        await setAdminCloudRunCap(account, parsed.data, auth.principal),
      );
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);

/** Drops the account's override, so the default cap applies again. */
export const DELETE = adminRoute(
  'cloud/run-caps/[accountKind]/[accountId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;
    const account = await accountOf(params);
    if (account instanceof Response) return account;
    const parsed = await parseAdminBody(
      request,
      adminCloudRunCapClearBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return cloudRunAdminJson(
        await clearAdminCloudRunCap(account, parsed.data, auth.principal),
      );
    } catch (error) {
      return cloudRunAdminErrorResponse(error);
    }
  },
);
