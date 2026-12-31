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

export function requestWorkOwnerNeedsLookup(
  user: Pick<CurrentCanopyApiUser, 'apiKeySource'>,
): boolean {
  return user.apiKeySource === 'COWORK_SESSION';
}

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

export interface WorkOwnerMissingContext {
  route: string;
  reason: 'no-claim' | 'unbound-session';
  userId: number;
  apiKeyId: number;
  apiKeySource: UserApiKeySource;
  userAgent: string | null;
}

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
  if (context.apiKeySource !== 'OAUTH_DESKTOP') return null;
  const code = await db.desktopOAuthCode.findFirst({
    where: { userId: context.userId, apiKeyId: context.apiKeyId },
    orderBy: { createdAt: 'desc' },
    select: { clientVersion: true },
  });
  return code?.clientVersion ?? null;
}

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
    } catch {}
  })();
}
