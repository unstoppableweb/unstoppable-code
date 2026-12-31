import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  listSharedAutomationsForBrowserUser,
  serializeAutomationError,
} from '@/lib/automations/automation-service';
import { requireBrandForRequest } from '@/lib/brand';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { getCurrentSessionUser } from '@/lib/session-user';

export async function respondSharedAutomations(
  request: Request,
): Promise<Response> {
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await isRemoteControlEntitledForBrowserUser(auth.user))) {
    return Response.json(
      { error: `${REMOTE_CONTROL_LABEL} is not available.` },
      { status: 404 },
    );
  }
  try {
    return Response.json(
      await listSharedAutomationsForBrowserUser(
        auth.user,
        new URL(request.url).searchParams,
      ),
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch (error) {
    const response = serializeAutomationError(error);
    if (response) return response;
    throw error;
  }
}
