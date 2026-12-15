import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { runSharedArtifactGc } from '@/lib/shared-artifacts/gc';
import { runSharedContainerArtifactGc } from '@/lib/shared-containers/artifact-gc-service';
import { isSharedContainerGcDisabled } from '@/lib/shared-containers/publication-config';
import { parseJsonBody } from '@/lib/teams/route-support';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Keep one sweep below the CronJob's 150-second curl timeout so the caller can
// observe the result and decide whether to drain another batch.
export const maxDuration = 90;

const log = loggerFor('shared-containers/artifact-gc');
const MAX_GC_REQUEST_BYTES = 1_024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const POST = internalRoute(
  'shared-containers/run-artifact-gc',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    if (isSharedContainerGcDisabled()) {
      return Response.json({
        disabled: true,
        examined: 0,
        referenced: 0,
        deleted: 0,
        failed: 0,
        expiredSessions: 0,
        expiredOwnerDepartureNotices: 0,
        retiredContainers: 0,
        dryRun: false,
        sharedArtifacts: { disabled: true, objectsExamined: 0 },
      });
    }
    const parsed = await parseJsonBody(request, {
      maxBytes: MAX_GC_REQUEST_BYTES,
    });
    if (!parsed.ok) return parsed.response;
    const record = isRecord(parsed.body) ? parsed.body : {};
    const options = {
      dryRun: record.dryRun === true,
      ...(typeof record.batchSize === 'number'
        ? { batchSize: record.batchSize }
        : {}),
    };
    // The shared-container sweep runs first, so the newer artifact sweep can
    // never starve it of the request's time budget.
    const container = await runSharedContainerArtifactGc(options).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    // Shared artifacts (CAN-8016) sweep after it, in isolation: a failure in
    // either sweep is reported under its own key and never stops the other.
    // Its keys differ from the top-level counters, so the CronJob's drain
    // check reads each sweep separately.
    const sharedArtifacts = await runSharedArtifactGc(options).then(
      (artifacts) => {
        if (artifacts.failed > 0)
          log.warn('shared artifact GC requires operator attention', {
            ...artifacts,
          });
        return {
          objectsExamined: artifacts.examined,
          objectsReferenced: artifacts.referenced,
          objectsDeleted: artifacts.deleted,
          objectsFailed: artifacts.failed,
          expiredUploadsDeleted: artifacts.expiredUploadsDeleted,
          committedUploadsDeleted: artifacts.committedUploadsDeleted,
          dryRun: artifacts.dryRun,
        };
      },
      (error: unknown) => {
        log.error('shared artifact GC failed', { error });
        return { failed: true, objectsExamined: 0 };
      },
    );
    if (!container.ok) {
      // The artifact sweep still ran; keep its outcome on record.
      log.error('shared-container artifact GC failed', {
        error: container.error,
        sharedArtifacts,
      });
      return jsonError(500, 'Shared-container artifact GC failed');
    }
    const result = container.result;
    if (result.failed > 0) {
      log.warn('shared-container artifact GC requires operator attention', {
        ...result,
      });
    }
    log.info('shared-container artifact GC completed', {
      ...result,
      sharedArtifacts,
    });
    return Response.json({ ...result, sharedArtifacts });
  },
);
