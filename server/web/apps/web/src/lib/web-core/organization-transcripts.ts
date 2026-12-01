import 'server-only';
import {
  CORE_ORGANIZATION_TRANSCRIPT_INSTRUCTIONS as I,
  CORE_ORGANIZATION_TRANSCRIPT_QUERIES as Q,
  ORG_TRANSCRIPT_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import { isOrganizationTranscriptBrowserEnabled } from '@/lib/feature-flags/organization-transcripts';
import { listOrgTranscriptAccessEvents } from '@/lib/org-transcripts/access-log';
import {
  authorizeOrgTranscriptAccess,
  type OrgTranscriptAccess,
} from '@/lib/org-transcripts/authz';
import { OrgTranscriptError } from '@/lib/org-transcripts/errors';
import {
  createOrgTranscriptExport,
  deleteOrgTranscriptExport,
  estimateOrgTranscriptExport,
  listOrgTranscriptExports,
} from '@/lib/org-transcripts/export-service';
import { selectionFilters } from '@/lib/org-transcripts/export-filters';
import { listOrgTranscriptSessions } from '@/lib/org-transcripts/session-query';
import { getOrgTranscriptSession } from '@/lib/org-transcripts/session-read';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { TeamServiceError } from '@/lib/teams/team-service';
import type { WebCoreSession } from './connections';
import { defineWebCoreOperation, refuse, WebCoreError } from './operations';

/**
 * Organization transcripts on the web core (docs/organization-transcripts.md).
 * Owners only, browser or desktop-key sessions only, never an agent session.
 * `available` is computed once per session; every call authorizes again
 * through `authorizeOrgTranscriptAccess`, so a stale answer is safe.
 */

const log = loggerFor('web-core-organization-transcripts');
const availability = new WeakMap<WebCoreSession, Promise<boolean>>();

async function computeAvailable(session: WebCoreSession): Promise<boolean> {
  const owned = await prisma.organizationUser.findMany({
    where: {
      userId: session.user.id,
      role: 'OWNER',
      organization: { deletedAt: null, personalOwnerUserId: null },
    },
    select: { organization: { select: { externalId: true } } },
  });
  for (const row of owned) {
    if (
      await isOrganizationTranscriptBrowserEnabled(row.organization.externalId)
    ) {
      return true;
    }
  }
  return false;
}

async function available(session: WebCoreSession): Promise<boolean> {
  if (
    (session.auth.kind !== 'browser' && session.auth.kind !== 'desktop-key') ||
    session.user.isAnonymous
  ) {
    return false;
  }
  let pending = availability.get(session);
  if (pending === undefined) {
    // Fail closed, and don't remember a failure: the next call asks again.
    pending = computeAvailable(session).catch((error: unknown) => {
      availability.delete(session);
      log.warn('Organization transcripts availability check failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return false;
    });
    availability.set(session, pending);
  }
  return pending;
}

/** Maps service refusals to typed web-core errors; `keyed` picks the retry directive. */
function mapError(error: unknown, keyed: boolean): unknown {
  if (error instanceof WebCoreError) return error;
  if (error instanceof TeamServiceError) {
    return error.status === 403
      ? refuse('permission_denied', 'Only owners can view transcripts.')
      : refuse('not_found', 'Organization not found.');
  }
  if (!(error instanceof OrgTranscriptError)) return error;
  const retry = keyed
    ? ({ kind: 'same_idempotency_key' } as const)
    : ({ kind: 'same_request' } as const);
  switch (error.kind) {
    case 'invalid':
      return refuse('invalid_argument', error.message);
    case 'not_found':
    case 'gone':
      return refuse('not_found', error.message);
    case 'too_large':
      return refuse('failed_precondition', 'The export is too large.', {
        code: ORG_TRANSCRIPT_ERROR_CODES.tooLarge,
        details: {
          sessionCount: error.details.sessionCount ?? 0,
          sessionLimit: error.details.sessionLimit ?? 0,
        },
      });
    case 'active_export_exists':
      return refuse('conflict', 'An export is already preparing.', {
        code: ORG_TRANSCRIPT_ERROR_CODES.activeExportExists,
      });
    case 'rate_limited':
      return refuse('resource_exhausted', 'Too many export requests.', {
        code: ORG_TRANSCRIPT_ERROR_CODES.rateLimited,
      });
    case 'not_deletable':
      return refuse(
        'failed_precondition',
        'A preparing export cannot be deleted.',
        {
          code: ORG_TRANSCRIPT_ERROR_CODES.notDeletable,
        },
      );
    case 'storage_unavailable':
      return refuse('unavailable', 'Stored transcripts are unavailable.', {
        code: ORG_TRANSCRIPT_ERROR_CODES.storageUnavailable,
        retry,
      });
    case 'capability_unavailable':
      return refuse('capability_unavailable', 'Exports are unavailable.');
    case 'busy':
      return refuse('resource_exhausted', error.message, { retry });
  }
}

async function authorized<T>(
  session: WebCoreSession,
  organizationId: string,
  keyed: boolean,
  run: (access: OrgTranscriptAccess) => Promise<T>,
): Promise<T> {
  try {
    return await run(
      await authorizeOrgTranscriptAccess(session.user.id, organizationId),
    );
  } catch (error) {
    throw mapError(error, keyed);
  }
}

const SESSIONS_LIST = Q['core.organizationTranscripts.sessions.list'];
const SESSION_GET = Q['core.organizationTranscripts.session.get'];
const EXPORTS_ESTIMATE = Q['core.organizationTranscripts.exports.estimate'];
const EXPORTS_LIST = Q['core.organizationTranscripts.exports.list'];
const ACCESS_EVENTS_LIST = Q['core.organizationTranscripts.accessEvents.list'];
const EXPORTS_CREATE = I['core.organizationTranscripts.exports.create'];
const EXPORTS_DELETE = I['core.organizationTranscripts.exports.delete'];

export const WEB_CORE_ORGANIZATION_TRANSCRIPT_OPERATIONS = {
  'core.organizationTranscripts.sessions.list': defineWebCoreOperation(
    'core.organizationTranscripts.sessions.list',
    SESSIONS_LIST,
    ({ session, params }) =>
      authorized(session, params.organizationId, false, (access) =>
        listOrgTranscriptSessions(access, {
          filters: selectionFilters(params),
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
          ...(params.limit === undefined ? {} : { limit: params.limit }),
          ...(params.includeFilterOptions === undefined
            ? {}
            : { includeFilterOptions: params.includeFilterOptions }),
        }),
      ),
    available,
  ),
  'core.organizationTranscripts.session.get': defineWebCoreOperation(
    'core.organizationTranscripts.session.get',
    SESSION_GET,
    ({ session, params }) =>
      authorized(session, params.organizationId, false, (access) =>
        getOrgTranscriptSession(access, params.sessionId, params.turnsCursor),
      ),
    available,
  ),
  'core.organizationTranscripts.exports.estimate': defineWebCoreOperation(
    'core.organizationTranscripts.exports.estimate',
    EXPORTS_ESTIMATE,
    ({ session, params }) =>
      authorized(session, params.organizationId, false, (access) =>
        estimateOrgTranscriptExport(access, params),
      ),
    available,
  ),
  'core.organizationTranscripts.exports.list': defineWebCoreOperation(
    'core.organizationTranscripts.exports.list',
    EXPORTS_LIST,
    ({ session, params }) =>
      authorized(session, params.organizationId, false, (access) =>
        listOrgTranscriptExports(access, params),
      ),
    available,
  ),
  'core.organizationTranscripts.accessEvents.list': defineWebCoreOperation(
    'core.organizationTranscripts.accessEvents.list',
    ACCESS_EVENTS_LIST,
    ({ session, params }) =>
      authorized(session, params.organizationId, false, (access) =>
        listOrgTranscriptAccessEvents(access, params),
      ),
    available,
  ),
  'core.organizationTranscripts.exports.create': defineWebCoreOperation(
    'core.organizationTranscripts.exports.create',
    EXPORTS_CREATE,
    ({ session, params }) => {
      const { _meta, ...request } = params;
      return authorized(session, params.organizationId, true, (access) =>
        createOrgTranscriptExport(access, request, {
          principalId: session.principalId,
          idempotencyKey: _meta.idempotencyKey,
        }),
      );
    },
    available,
  ),
  'core.organizationTranscripts.exports.delete': defineWebCoreOperation(
    'core.organizationTranscripts.exports.delete',
    EXPORTS_DELETE,
    ({ session, params }) =>
      authorized(session, params.organizationId, true, (access) =>
        deleteOrgTranscriptExport(access, params.exportId, {
          principalId: session.principalId,
          idempotencyKey: params._meta.idempotencyKey,
        }),
      ),
    available,
  ),
};
