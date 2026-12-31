import 'server-only';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';

const send = makeTransactionalEmailSender({
  log: loggerFor('live-share/email'),
});

export const LIVE_SHARE_INVITE_TEMPLATE_KEY = 'live-share-invite';

export async function sendLiveShareInviteEmail(input: {
  email: string;
  viewerId: string;
  shareId: string;
  title: string;
  ownerName: string;
  ownerEmail: string;
  organizationName: string | null;
  existingAccount: boolean;
}): Promise<void> {
  await send('generic-template', [{ email: input.email }], {
    templateKey: LIVE_SHARE_INVITE_TEMPLATE_KEY,
    templateDataJson: JSON.stringify({
      title: input.title,
      ownerName: input.ownerName,
      ownerEmail: input.ownerEmail,
      organizationName: input.organizationName,
      shareId: input.shareId,
      existingAccount: input.existingAccount,
    }),
    businessKey: `live-share-invite:${input.viewerId}`,
  });
}
