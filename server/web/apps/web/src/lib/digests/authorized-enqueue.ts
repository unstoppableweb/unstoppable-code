import {
  requestOnDemandDigest,
  type DigestRequestIdempotencyContext,
  type RequestOnDemandDigestResult,
} from './digest-enqueue-service';
import { requireEditableOrg } from './preferences-service';

export interface RequestAuthorizedOrgDigestInput {
  userId: number;
  organizationExternalId: string;
  periodStart: Date;
  periodEnd: Date;
  now: Date;
  idempotency?: DigestRequestIdempotencyContext;
}

export async function requestAuthorizedOrgDigest(
  input: RequestAuthorizedOrgDigestInput,
): Promise<RequestOnDemandDigestResult> {
  await requireEditableOrg(input.userId, input.organizationExternalId);
  return requestOnDemandDigest({
    subjectType: 'ORGANIZATION',
    subjectExternalId: input.organizationExternalId,
    requestedByUserId: input.userId,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    now: input.now,
    ...(input.idempotency === undefined
      ? {}
      : { idempotency: input.idempotency }),
  });
}
