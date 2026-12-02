import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';

/**
 * Publishes one share email. `requireDelivery` makes a failed or refused
 * publish throw, so the delivery service can count it as failed and move on.
 */
const send = makeTransactionalEmailSender({
  log: loggerFor('shared-artifacts/share-email'),
  requireDelivery: true,
});

export const SHARED_ARTIFACT_SHARED_TEMPLATE_KEY = 'shared-artifact-shared';

/**
 * The exact fields of the worker's strict `shared-artifact-shared` schema, in
 * send order. The worker drops a payload with any extra or missing field,
 * permanently.
 */
export const SHARED_ARTIFACT_SHARED_EMAIL_FIELDS = [
  'sharerName',
  'artifactTitle',
  'audienceName',
  'sharePath',
] as const;

export interface SharedArtifactSharedEmailData {
  /** Who shared it, 1 to 256 characters after trimming. */
  sharerName: string;
  /** 1 to 256 characters after trimming. */
  artifactTitle: string;
  /** The team or organization it was shared with, 1 to 256 characters. */
  audienceName: string;
  /** `/share/artifacts/<external id>`, built by `sharedArtifactSharePath`. */
  sharePath: string;
}

/**
 * `shared-artifact-shared:<artifactExternalId>:<team|org>:<ownerExternalId>:<userExternalId>`.
 * Three UUIDs plus fixed text, about 140 characters, so it stays under the
 * event identifier limit (200) with no hashing. It has no move counter on
 * purpose: once the pipeline deduplicates (CAN-1763), an organization → team
 * → organization repeat collapses into one email.
 */
export function sharedArtifactSharedBusinessKey(input: {
  artifactExternalId: string;
  ownerKind: 'team' | 'org';
  ownerExternalId: string;
  userExternalId: string;
}): string {
  return `shared-artifact-shared:${input.artifactExternalId}:${input.ownerKind}:${input.ownerExternalId}:${input.userExternalId}`;
}

/**
 * Publish one share email to one recipient. Throws when the publish fails, so
 * the caller can count it; the sender has already logged it without the
 * address.
 */
export async function sendSharedArtifactSharedEmail(input: {
  email: string;
  businessKey: string;
  artifactExternalId: string;
  sharerName: string;
  artifactTitle: string;
  audienceName: string;
}): Promise<void> {
  // Built field by field so nothing outside the strict worker schema leaks in.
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
