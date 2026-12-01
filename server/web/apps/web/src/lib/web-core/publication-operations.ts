// ---------------------------------------------------------------------------
// Publication operations (CAN-5904), served by the web core only.
// `core.publication.delete` stops sharing one of the caller's plans: the
// hosted `SharedPlan` row is hard-deleted (`deleteSharedPlanRecord`), so the
// answer is a tombstone built from the row as it was. Desktop and the daemon
// do not register it and answer `capability_unavailable`; the desktop stops
// sharing through the REST compatibility path, so no production caller uses
// this operation yet.
// ---------------------------------------------------------------------------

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
    // Keys are scoped to the session's principal, so another user can never
    // replay this tombstone. The stored outcome replays after the row is
    // gone; if the delete commits but its outcome is not stored, a same-key
    // retry answers `not_found`, which callers treat as already revoked.
    withIdempotency(
      session,
      { name: NAME, result: definition.result },
      params._meta.idempotencyKey,
      params,
      async () => {
        // Loaded on call: the session bridge pulls in the auth stack, which
        // must stay out of the manifest's import graph.
        const { getCanopyApiUserForWebSession } =
          await import('@/lib/plans/plan-web-session');
        const user = await getCanopyApiUserForWebSession(session.request, {
          sessionUser: session.user,
        });
        if (!user) throw refuse('unauthenticated', 'Sign in to stop sharing.');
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
