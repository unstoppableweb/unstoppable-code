import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';

const send = makeTransactionalEmailSender({
  log: loggerFor('shared-containers/email'),
});

export async function sendSharedContainerInviteEmail(input: {
  email: string;
  notificationKey: string;
  containerTitle: string;
  ownerName: string;
  organizationName: string | null;
  existingAccount: boolean;
}): Promise<void> {
  await send('generic-template', [{ email: input.email }], {
    templateKey: 'shared-container-invite',
    templateDataJson: JSON.stringify({
      containerTitle: input.containerTitle,
      ownerName: input.ownerName,
      organizationName: input.organizationName,
      existingAccount: input.existingAccount,
    }),
    businessKey: input.notificationKey,
  });
}
