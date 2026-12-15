import 'server-only';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';

const send = makeTransactionalEmailSender({
  log: loggerFor('live-share/email'),
});

export const LIVE_SHARE_INVITE_TEMPLATE_KEY = 'live-share-invite';

/**
 * The invitation email (CAN-10166): to an existing account ("sign in") or to
 * an address with none ("create an account"). The owner never sees which.
 * Its business key is the viewer row's id, so a retry sends it once.
 */
export async function sendLiveShareInviteEmail(input: {
  email: string;
  viewerId: string;
  title: string;
  ownerName: string;
  ownerEmail: string;
  organizationName: string | null;
  existingAccount: boolean;
}): Promise<void> {
  await send('generic-template', [{ email: input.email }], {
    templateKey: LIVE_SHARE_INVITE_TEMPLATE_KEY,
    // Built field by field: the worker's schema is strict.
    templateDataJson: JSON.stringify({
      title: input.title,
      ownerName: input.ownerName,
      ownerEmail: input.ownerEmail,
      organizationName: input.organizationName,
      existingAccount: input.existingAccount,
    }),
    businessKey: `live-share-invite:${input.viewerId}`,
  });
}
