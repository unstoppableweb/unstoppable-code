import { SHARED_CONTAINER_CLOUD_CHAT_OWNER_ORGANIZATION_MISMATCH_ERROR_CODE } from '@canopy/protocol/shared-containers';
import { InviteTeammateRefusal } from '@canopy/ui-app/sharing/invite-teammate-refusal';

export const SHARE_OUTSIDE_OWNER_ORGANIZATION_COPY =
  'Share this chat with members of the organization that owns its project.';

/**
 * The error a failed cloud chat invite throws into the invite dialog.
 *
 * An organization-owned chat can be shared only into its owning organization
 * (CAN-3458). The picker offers just that organization, but it can't when the
 * user has since left it, so the server's refusal is the only explanation.
 * That case becomes an {@link InviteTeammateRefusal}, which the dialog shows
 * as-is. Everything else stays a plain error behind the dialog's retry copy.
 */
export async function shareInviteFailure(response: Response): Promise<Error> {
  let code: unknown;
  try {
    const body: unknown = await response.json();
    if (typeof body === 'object' && body !== null)
      code = Reflect.get(body, 'code');
  } catch {
    code = undefined;
  }
  if (
    code === SHARED_CONTAINER_CLOUD_CHAT_OWNER_ORGANIZATION_MISMATCH_ERROR_CODE
  ) {
    return new InviteTeammateRefusal(SHARE_OUTSIDE_OWNER_ORGANIZATION_COPY);
  }
  return new Error(`Request failed (${response.status})`);
}
