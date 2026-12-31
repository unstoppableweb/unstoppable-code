import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { runSharedArtifactGc } from '@/lib/shared-artifacts/gc';
import { runSharedContainerArtifactGc } from '@/lib/shared-containers/artifact-gc-service';
import { pruneExpiredOwnerDepartureNotices } from '@/lib/shared-containers/owner-departure-service';
import { isSharedContainerGcDisabled } from '@/lib/shared-containers/publication-config';
import { parseJsonBody } from '@/lib/teams/route-support';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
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
    if (isSharedContainerGcDisabled()) {
      try {
        const notices = await pruneExpiredOwnerDepartureNotices(options);
        return Response.json({
          disabled: true,
          examined: 0,
          referenced: 0,
          deleted: 0,
          failed: 0,
          expiredSessions: 0,
          expiredOwnerDepartureNotices: notices.deleted,
          retiredContainers: 0,
          dryRun: options.dryRun,
          sharedArtifacts: { disabled: true, objectsExamined: 0 },
        });
      } catch (error) {
        log.error('Owner departure notice pruning failed', { error });
        return jsonError(500, 'Owner departure notice pruning failed');
      }
    }
    const container = await runSharedContainerArtifactGc(options).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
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
          livePublicLinksTurnedOff: artifacts.live.publicLinksTurnedOff,
          liveViewerSessionsEnded: artifacts.live.viewerSessionsEnded,
          liveViewerSessionsDeleted: artifacts.live.viewerSessionsDeleted,
          dryRun: artifacts.dryRun,
        };
      },
      (error: unknown) => {
        log.error('shared artifact GC failed', { error });
        return { failed: true, objectsExamined: 0 };
      },
    );
    if (!container.ok) {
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
