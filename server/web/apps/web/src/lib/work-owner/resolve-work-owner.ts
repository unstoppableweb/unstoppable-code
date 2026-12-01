// ---------------------------------------------------------------------------
// Database-backed and request-level work-owner resolution (CAN-3462). The
// decisions themselves live in the pure `verified-work-owner.ts`; this module
// adds the Core-session lookup, the per-request source choice, and the
// sampled missing-owner diagnostics.
// ---------------------------------------------------------------------------

import { AI_CREDITS_WORK_OWNER_HEADER } from '@canopy/protocol';
import type { UserApiKeySource } from '@/lib/api-keys';
import {
  organizationMemberships,
  type CurrentCanopyApiUser,
  type OrganizationMembershipRef,
} from '@/lib/canopy-api-auth';
import { loggerFor } from '@/lib/logger';
import { getRequestId } from '@/lib/observability/request-context';
import { prisma } from '@/lib/prisma';
import { cloudRunOfAiCreditsSession } from '@/lib/web-core/cloud-run-session-id';
import {
  verifyCoreSessionWorkOwner,
  verifyWorkOwner,
  type CoreSessionBinding,
  type WorkOwnerResolution,
  type WorkOwnerSource,
} from './verified-work-owner';

const logger = loggerFor('work-owner');

type WorkOwnerDb = Pick<typeof prisma, 'cloudChat' | 'cloudChatCoreSession'>;
type WorkOwnerMissingDb = Pick<typeof prisma, 'desktopOAuthCode'>;

/**
 * Resolve the verified owner of a request's work. Only the `core-session`
 * source reads the database. Database errors propagate so callers keep them
 * retryable instead of turning them into a refusal.
 */
export async function resolveVerifiedWorkOwner(
  source: WorkOwnerSource,
  memberships: readonly OrganizationMembershipRef[],
  db: WorkOwnerDb = prisma,
): Promise<WorkOwnerResolution> {
  if (source.kind !== 'core-session') {
    return verifyWorkOwner(source, memberships);
  }
  if (source.coreSessionId === null || source.coreSessionId === '') {
    return { status: 'missing', reason: 'unbound-session' };
  }
  // A cloud workflow run's session is bound to its run, not a chat (CP-68).
  const runId = cloudRunOfAiCreditsSession(source.coreSessionId);
  if (runId !== null) {
    const binding = await pipelineRunBinding(runId, source.userId);
    return verifyCoreSessionWorkOwner(
      binding === null ? [] : [binding],
      source.userId,
      memberships,
    );
  }
  let bindings = await db.cloudChat.findMany({
    where: { coreAgentSessionId: source.coreSessionId },
    select: {
      workspace: {
        select: {
          ownerOrganization: { select: { id: true, externalId: true } },
          account: { select: { userId: true } },
        },
      },
    },
    take: 2,
  });
  if (bindings.length === 0) {
    const superseded = await db.cloudChatCoreSession.findMany({
      where: { coreAgentSessionId: source.coreSessionId },
      select: {
        chat: {
          select: {
            workspace: {
              select: {
                ownerOrganization: { select: { id: true, externalId: true } },
                account: { select: { userId: true } },
              },
            },
          },
        },
      },
      take: 2,
    });
    bindings = superseded.map((row) => row.chat);
  }
  return verifyCoreSessionWorkOwner(bindings, source.userId, memberships);
}

/**
 * A cloud workflow run as the binding its AI Credits session's owner comes
 * from (CP-68): the run's organization, or none for a person's run, which
 * only that person's session may spend for. Null for a run that is gone.
 */
async function pipelineRunBinding(
  operationId: string,
  userId: number,
): Promise<CoreSessionBinding | null> {
  const run = await prisma.webCoreOperation.findUnique({
    where: { externalId: operationId },
    select: { ownerKind: true, ownerId: true },
  });
  if (run === null) return null;
  if (run.ownerKind === 'organization') {
    const organization = await prisma.organization.findUnique({
      where: { externalId: run.ownerId },
      select: { id: true, externalId: true },
    });
    return organization === null
      ? null
      : { workspace: { ownerOrganization: organization, account: { userId } } };
  }
  if (run.ownerKind !== 'principal' || !run.ownerId.startsWith('user:'))
    return null;
  // A person's run is bound to that person's account, so only their own
  // session spends for it.
  const owner = await prisma.user.findUnique({
    where: { externalId: run.ownerId.slice('user:'.length) },
    select: { id: true },
  });
  return owner === null
    ? null
    : {
        workspace: {
          ownerOrganization: null,
          account: { userId: owner.id },
        },
      };
}

/**
 * Whether resolving this principal's owner reads the database. Only a Cowork
 * session key does (its owner is the chat bound to its Core session); the LLM
 * proxy defers that lookup into its admission gate so it runs alongside
 * funding instead of adding a round trip before the upstream connect.
 */
export function requestWorkOwnerNeedsLookup(
  user: Pick<CurrentCanopyApiUser, 'apiKeySource'>,
): boolean {
  return user.apiKeySource === 'COWORK_SESSION';
}

/**
 * Resolve the owner of an authenticated API request (LLM proxy, model-routing
 * resolve). A short-lived Cowork session key is owned by the chat its Core
 * session is bound to and any header it carries is ignored; every other key
 * uses the desktop's claim. A missing owner is logged (sampled, detached) and
 * returned for the caller to keep its legacy path.
 */
export async function resolveRequestWorkOwner(
  request: Request,
  user: CurrentCanopyApiUser,
  route: string,
  db: WorkOwnerDb & WorkOwnerMissingDb = prisma,
): Promise<WorkOwnerResolution> {
  const source: WorkOwnerSource = requestWorkOwnerNeedsLookup(user)
    ? {
        kind: 'core-session',
        coreSessionId: user.sessionToken?.coreSessionId ?? null,
        userId: user.id,
      }
    : {
        kind: 'claim',
        header: request.headers.get(AI_CREDITS_WORK_OWNER_HEADER),
      };
  const resolution = await resolveVerifiedWorkOwner(
    source,
    organizationMemberships(user),
    db,
  );
  if (resolution.status === 'missing') {
    void logWorkOwnerMissing(
      {
        route,
        reason: resolution.reason,
        userId: user.id,
        apiKeyId: user.apiKeyId,
        apiKeySource: user.apiKeySource,
        userAgent: request.headers.get('user-agent'),
      },
      db,
    );
  } else if (resolution.status === 'refused') {
    const requestId = getRequestId();
    logger.warn('work_owner_refused', {
      ...(requestId ? { requestId } : {}),
      route,
      code: resolution.code,
      userId: user.id,
      apiKeyId: user.apiKeyId,
      apiKeySource: user.apiKeySource,
    });
  }
  return resolution;
}

// ---------------------------------------------------------------------------
// Missing-owner diagnostics.
// ---------------------------------------------------------------------------

export interface WorkOwnerMissingContext {
  route: string;
  reason: 'no-claim' | 'unbound-session';
  userId: number;
  apiKeyId: number;
  apiKeySource: UserApiKeySource;
  /** The harness user agent, when the request carried one. */
  userAgent: string | null;
}

/**
 * One log line per key and reason per window per instance. Older builds send
 * every request without the header, and the version lookup is a query, so the
 * log is sampled rather than paid per proxied request.
 */
const MISSING_LOG_WINDOW_MS = 60 * 60 * 1000;
const MISSING_LOG_MAX_KEYS = 1000;
const recentMissingLogs = new Map<string, number>();

function shouldLogMissing(key: string, now: number): boolean {
  const last = recentMissingLogs.get(key);
  if (last !== undefined && now - last < MISSING_LOG_WINDOW_MS) return false;
  if (recentMissingLogs.size >= MISSING_LOG_MAX_KEYS) {
    const oldest = recentMissingLogs.keys().next();
    if (!oldest.done) recentMissingLogs.delete(oldest.value);
  }
  recentMissingLogs.delete(key);
  recentMissingLogs.set(key, now);
  return true;
}

async function lookUpSignInClientVersion(
  context: WorkOwnerMissingContext,
  db: WorkOwnerMissingDb,
): Promise<string | null> {
  // Only desktop sign-in keys have a sign-in record. Older builds, the ones
  // that omit the header, send no version header either, so the version they
  // signed in with is the best evidence of who still needs to upgrade.
  if (context.apiKeySource !== 'OAUTH_DESKTOP') return null;
  const code = await db.desktopOAuthCode.findFirst({
    where: { userId: context.userId, apiKeyId: context.apiKeyId },
    orderBy: { createdAt: 'desc' },
    select: { clientVersion: true },
  });
  return code?.clientVersion ?? null;
}

/**
 * Log a request whose owner could not be established. Never blocks and never
 * throws: the lookup runs detached and swallows its own failures, so a
 * diagnostics problem cannot fail or slow the request it describes.
 */
export function logWorkOwnerMissing(
  context: WorkOwnerMissingContext,
  db: WorkOwnerMissingDb = prisma,
): Promise<void> {
  if (!shouldLogMissing(`${context.apiKeyId}:${context.reason}`, Date.now())) {
    return Promise.resolve();
  }
  const requestId = getRequestId();
  return (async (): Promise<void> => {
    let clientVersion: string | null = null;
    try {
      clientVersion = await lookUpSignInClientVersion(context, db);
    } catch {
      clientVersion = null;
    }
    try {
      logger.info('work_owner_missing', {
        ...(requestId ? { requestId } : {}),
        route: context.route,
        reason: context.reason,
        userId: context.userId,
        apiKeyId: context.apiKeyId,
        apiKeySource: context.apiKeySource,
        userAgent: context.userAgent?.slice(0, 256) ?? null,
        clientVersion,
      });
    } catch {
      // Diagnostics only.
    }
  })();
}
