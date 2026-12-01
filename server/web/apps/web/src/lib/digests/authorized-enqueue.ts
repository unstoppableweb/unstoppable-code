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

/**
 * Compose the existing organization route's editor gate and digest enqueue for
 * direct-service callers. The role check intentionally does not require Teams;
 * billing eligibility and spendable credits remain in the enqueue service.
 */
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
