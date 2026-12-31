import 'server-only';
import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';

const send = makeTransactionalEmailSender({
  log: loggerFor('shared-artifacts/people-email'),
  requireDelivery: true,
});

export const SHARED_ARTIFACT_INVITE_TEMPLATE_KEY = 'shared-artifact-invite';

export const SHARED_ARTIFACT_INVITE_EMAIL_FIELDS = [
  'inviterName',
  'inviterEmail',
  'artifactTitle',
  'organizationName',
  'sharePath',
  'existingAccount',
] as const;

export interface SharedArtifactInviteEmailData {
  inviterName: string;
  inviterEmail: string;
  artifactTitle: string;
  organizationName: string | null;
  sharePath: string;
  existingAccount: boolean;
}

export async function sendSharedArtifactInviteEmail(input: {
  email: string;
  personId: string;
  artifactExternalId: string;
  inviterName: string;
  inviterEmail: string;
  artifactTitle: string;
  organizationName: string | null;
  existingAccount: boolean;
}): Promise<void> {
  const templateData: SharedArtifactInviteEmailData = {
    inviterName: input.inviterName,
    inviterEmail: input.inviterEmail,
    artifactTitle: input.artifactTitle,
    organizationName: input.organizationName,
    sharePath: sharedArtifactSharePath(input.artifactExternalId),
    existingAccount: input.existingAccount,
  };
  await send('generic-template', [{ email: input.email }], {
    templateKey: SHARED_ARTIFACT_INVITE_TEMPLATE_KEY,
    templateDataJson: JSON.stringify(templateData),
    businessKey: `shared-artifact-invite:${input.personId}`,
  });
}
