import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';

const send = makeTransactionalEmailSender({
  log: loggerFor('shared-artifacts/share-email'),
  requireDelivery: true,
});

export const SHARED_ARTIFACT_SHARED_TEMPLATE_KEY = 'shared-artifact-shared';

export const SHARED_ARTIFACT_SHARED_EMAIL_FIELDS = [
  'sharerName',
  'artifactTitle',
  'audienceName',
  'sharePath',
] as const;

export interface SharedArtifactSharedEmailData {
  sharerName: string;
  artifactTitle: string;
  audienceName: string;
  sharePath: string;
}

export function sharedArtifactSharedBusinessKey(input: {
  artifactExternalId: string;
  ownerKind: 'team' | 'org';
  ownerExternalId: string;
  userExternalId: string;
}): string {
  return `shared-artifact-shared:${input.artifactExternalId}:${input.ownerKind}:${input.ownerExternalId}:${input.userExternalId}`;
}

export async function sendSharedArtifactSharedEmail(input: {
  email: string;
  businessKey: string;
  artifactExternalId: string;
  sharerName: string;
  artifactTitle: string;
  audienceName: string;
}): Promise<void> {
  const templateData: SharedArtifactSharedEmailData = {
    sharerName: input.sharerName,
    artifactTitle: input.artifactTitle,
    audienceName: input.audienceName,
    sharePath: sharedArtifactSharePath(input.artifactExternalId),
  };
  await send('generic-template', [{ email: input.email }], {
    templateKey: SHARED_ARTIFACT_SHARED_TEMPLATE_KEY,
    templateDataJson: JSON.stringify(templateData),
    businessKey: input.businessKey,
  });
}
