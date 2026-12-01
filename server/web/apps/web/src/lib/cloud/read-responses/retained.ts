import { listRetainedItems } from '@/lib/cloud/cloud-lifecycle-service';
import { cloudTrashGate } from '@/lib/cloud/cloud-trash-gate';
import { getCurrentSessionUser } from '@/lib/session-user';

/** `GET /api/cloud/retained`; shared with the first screen (see `workspaces.ts`). */
export async function respondCloudRetained(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const gate = await cloudTrashGate(auth.user);
  if (gate) return gate;
  return Response.json(await listRetainedItems(auth.user.id));
}
