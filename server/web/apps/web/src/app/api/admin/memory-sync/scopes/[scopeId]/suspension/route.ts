import { z } from 'zod';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';
import { setMemoryScopeSuspension } from '@/lib/memory-sync/maintenance';
import { adminRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ scopeId: string }>;
}

const SuspensionSchema = z.strictObject({
  suspended: z.boolean(),
  reason: z.string().trim().min(1).max(256).nullable(),
});

/**
 * The per-scope memory sync kill switch (CAN-5184): an operator suspends a
 * scope's writes, which devices retry later, or resumes them. Reads continue.
 */
export const PUT = adminRoute(
  'memory-sync/scopes/[scopeId]/suspension',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const body = await parseAdminBody(request, SuspensionSchema);
    if (!body.ok) return body.response;
    const { scopeId } = await params;
    if (!z.uuid().safeParse(scopeId).success) {
      return jsonError(404, 'Memory scope not found');
    }
    const result = await setMemoryScopeSuspension({
      scopeId: scopeId.toLowerCase(),
      suspended: body.data.suspended,
      reason: body.data.reason,
    });
    if (!result.found) return jsonError(404, 'Memory scope not found');
    return Response.json({
      scopeId: scopeId.toLowerCase(),
      suspended: body.data.suspended,
      changed: result.changed,
    });
  },
);
