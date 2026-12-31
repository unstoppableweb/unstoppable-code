import 'server-only';
import {
  CORE_PUBLICATION_INSTRUCTION_DEFINITIONS,
  PUBLICATION_REVISION_CONFLICT_CODE,
  type Publication,
  type PublicationScope,
} from '@canopy/protocol/canopy-core';
import { PlanServiceError } from '@/lib/plans/plan-errors';
import {
  deleteSharedPlanRecord,
  type DeletedSharedPlan,
} from '@/lib/plans/plan-service';
import { withIdempotency } from '@/lib/web-core/idempotency';
import { defineWebCoreOperation, refuse } from '@/lib/web-core/operations';

const NAME = 'core.publication.delete';
const definition = CORE_PUBLICATION_INSTRUCTION_DEFINITIONS[NAME];

const SCOPES: Readonly<
  Record<DeletedSharedPlan['ownerType'], PublicationScope>
> = {
  USER: 'private_link',
  TEAM: 'team',
  ORGANIZATION: 'organization',
};

function tombstone(plan: DeletedSharedPlan): Publication {
  return {
    publicationId: plan.externalId,
    resource: {
      kind: 'plan',
      id: plan.clientLocalPlanId,
      revision: plan.localRevisionNumber,
      digest: plan.snapshotHash,
    },
    scope: SCOPES[plan.ownerType],
    audienceIds: plan.audienceExternalId ? [plan.audienceExternalId] : [],
    sourceRevision: plan.localRevisionNumber,
    sourceDigest: plan.snapshotHash,
    remoteId: plan.externalId,
    state: 'revoked',
    consent: 'explicit_user',
    createdAt: plan.createdAt.toISOString(),
    updatedAt: plan.updatedAt.toISOString(),
    revision: plan.remoteRevisionNumber,
  };
}

export const WEB_CORE_PUBLICATION_OPERATIONS = {
  [NAME]: defineWebCoreOperation(NAME, definition, ({ session, params }) =>
    withIdempotency(
      session,
      { name: NAME, result: definition.result },
      params._meta.idempotencyKey,
      params,
      async () => {
        const { getCanopyApiUserForWebSession } =
          await import('@/lib/plans/plan-web-session');
        const user = await getCanopyApiUserForWebSession(session.request, {
          sessionUser: session.user,
        });
        if (!user) throw refuse('unauthenticated', 'Log in to stop sharing.');
        try {
          return tombstone(
            await deleteSharedPlanRecord(user, params.publicationId, {
              expectedRemoteRevisionNumber: params.expectedRevision,
            }),
          );
        } catch (error) {
          if (error instanceof PlanServiceError && error.status === 404)
            throw refuse('not_found', 'No such publication.');
          if (error instanceof PlanServiceError && error.status === 409)
            throw refuse('conflict', 'The publication has changed.', {
              code: PUBLICATION_REVISION_CONFLICT_CODE,
              retry: { kind: 'after_refresh', resource: params.publicationId },
            });
          throw error;
        }
      },
    ),
  ),
};
