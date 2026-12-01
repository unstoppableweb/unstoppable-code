import {
  MAX_EMAIL_URL_LENGTH,
  type LaunchEmailTemplate,
} from '@canopy/email-events';

import { submitEmailEvent } from '@/lib/email/email-transport-composition';
import { isMcpServerEnabledForEnvironment } from '@/lib/feature-flags/mcp-server';
import { buildEmailEvents } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  fromPrismaMcpServer,
  isAgentConnectionBrand,
  type HostedMcpServer,
} from '@/lib/oauth-server/contract';
import { oauthServerIdentityFor } from '@/lib/oauth-server/issuer';

const log = loggerFor('external-agents/organization-notices');

const SERVER_TITLES = {
  account: 'Account and organizations',
  tasks: 'Tasks',
} as const satisfies Record<HostedMcpServer, string>;

const ORGANIZATION_NOTICE_TEMPLATE_KEY =
  'external-agent-organization-included' as const;
const MAX_DELIVERY_ATTEMPTS = 8;
const INITIAL_RETRY_DELAY_MS = 5 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;

export type SweepCounts = {
  fannedOut: number;
  delivered: number;
  failed: number;
  dropped: number;
  exhausted: number;
};

type FanoutCandidate = { id: number };

type DueDeliveryCandidate = {
  id: number;
  attempts: number;
  inclusionId: number;
  recipientUserId: number;
};

type ClaimedDelivery = {
  id: number;
  attempts: number;
  recipientUserId: number;
};

type OrganizationOwnerNoticeData = {
  inclusion: {
    externalId: string;
    organization: {
      externalId: string;
      name: string;
      deletedAt: Date | null;
      personalOwnerUserId: number | null;
      users: Array<{ userId: number }>;
    };
    agentConnection: {
      brand: string;
      server: Parameters<typeof fromPrismaMcpServer>[0];
      verified: boolean;
      clientName: string;
      user: { name: string | null };
    };
  };
  recipient: {
    externalId: string;
    email: string | null;
    name: string | null;
  };
};

function nextRetryAt(now: Date, attemptsBeforeClaim: number): Date {
  const delay = Math.min(
    MAX_RETRY_DELAY_MS,
    INITIAL_RETRY_DELAY_MS * 2 ** attemptsBeforeClaim,
  );
  return new Date(now.getTime() + delay);
}

/** At most 120 UTF-16 units (the email schema's limit), cut at a whole character. */
function boundedDisplayName(value: string | null, fallback: string): string {
  let bounded = '';
  for (const character of value?.trim() ?? '') {
    if (bounded.length + character.length > 120) break;
    bounded += character;
  }
  bounded = bounded.trim();
  return bounded.length === 0 ? fallback : bounded;
}

/** Lock one pending inclusion and atomically fan it out to current owners. */
async function fanOutOneInclusion(now: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const [candidate] = await tx.$queryRaw<FanoutCandidate[]>`
      SELECT inclusion.id
      FROM agent_connection_organization_accesses AS inclusion
      WHERE inclusion.notice_fanned_out_at IS NULL
      ORDER BY inclusion.notice_queued_at ASC, inclusion.id ASC
      FOR UPDATE OF inclusion SKIP LOCKED
      LIMIT 1
    `;
    if (candidate === undefined) return false;

    const inclusion = await tx.agentConnectionOrganizationAccess.findUnique({
      where: { id: candidate.id },
      select: {
        organization: {
          select: {
            id: true,
            deletedAt: true,
            personalOwnerUserId: true,
            users: {
              where: { role: 'OWNER' },
              select: { userId: true },
            },
          },
        },
      },
    });

    if (
      inclusion !== null &&
      inclusion.organization.deletedAt === null &&
      inclusion.organization.personalOwnerUserId === null &&
      inclusion.organization.users.length > 0
    ) {
      await tx.agentConnectionOrganizationNoticeDelivery.createMany({
        data: inclusion.organization.users.map((owner) => ({
          inclusionId: candidate.id,
          recipientUserId: owner.userId,
          nextAttemptAt: now,
        })),
        skipDuplicates: true,
      });
    }

    // A deleted organization is intentionally marked complete with no
    // recipients; a later owner cannot receive a stale first-inclusion notice.
    await tx.agentConnectionOrganizationAccess.update({
      where: { id: candidate.id },
      data: { noticeFannedOutAt: now },
    });
    return true;
  });
}

/** Claim due deliveries before publishing so another sweep cannot double-send. */
async function claimDueDeliveries(
  now: Date,
  batchSize: number,
): Promise<ClaimedDelivery[]> {
  return prisma.$transaction(async (tx) => {
    const candidates = await tx.$queryRaw<DueDeliveryCandidate[]>`
      SELECT delivery.id, delivery.attempts,
        delivery.inclusion_id AS "inclusionId",
        delivery.recipient_user_id AS "recipientUserId"
      FROM agent_connection_organization_notice_deliveries AS delivery
      WHERE delivery.delivered_at IS NULL
        AND delivery.attempts < ${MAX_DELIVERY_ATTEMPTS}
        AND delivery.next_attempt_at <= ${now}
      ORDER BY delivery.next_attempt_at ASC, delivery.id ASC
      FOR UPDATE OF delivery SKIP LOCKED
      LIMIT ${batchSize}
    `;

    for (const candidate of candidates) {
      await tx.agentConnectionOrganizationNoticeDelivery.update({
        where: { id: candidate.id },
        data: {
          attempts: candidate.attempts + 1,
          nextAttemptAt: nextRetryAt(now, candidate.attempts),
        },
      });
    }

    return candidates.map((candidate) => ({
      id: candidate.id,
      attempts: candidate.attempts + 1,
      recipientUserId: candidate.recipientUserId,
    }));
  });
}

async function readDeliveryNotice(
  deliveryId: number,
  recipientUserId: number,
): Promise<OrganizationOwnerNoticeData | null> {
  return prisma.agentConnectionOrganizationNoticeDelivery.findUnique({
    where: { id: deliveryId },
    select: {
      inclusion: {
        select: {
          externalId: true,
          organization: {
            select: {
              externalId: true,
              name: true,
              deletedAt: true,
              personalOwnerUserId: true,
              users: {
                where: { userId: recipientUserId, role: 'OWNER' },
                select: { userId: true },
              },
            },
          },
          agentConnection: {
            select: {
              brand: true,
              server: true,
              verified: true,
              clientName: true,
              user: { select: { name: true } },
            },
          },
        },
      },
      recipient: {
        select: { externalId: true, email: true, name: true },
      },
    },
  });
}

async function dropDelivery(deliveryId: number): Promise<void> {
  await prisma.agentConnectionOrganizationNoticeDelivery.deleteMany({
    where: { id: deliveryId },
  });
}

async function deliverOne(
  deliveryId: number,
  recipientUserId: number,
  now: Date,
): Promise<'delivered' | 'failed' | 'dropped'> {
  try {
    const notice = await readDeliveryNotice(deliveryId, recipientUserId);
    if (
      notice === null ||
      notice.inclusion.organization.deletedAt !== null ||
      notice.inclusion.organization.personalOwnerUserId !== null ||
      notice.inclusion.organization.users.length === 0
    ) {
      await dropDelivery(deliveryId);
      return 'dropped';
    }

    const recipientEmail = notice.recipient.email?.trim() ?? '';
    if (recipientEmail.length === 0) return 'failed';

    const { brand, server, verified, clientName, user } =
      notice.inclusion.agentConnection;
    if (!isAgentConnectionBrand(brand)) return 'failed';

    const identity = oauthServerIdentityFor(brand);
    if (identity === null) return 'failed';

    const pageUrl = new URL(
      '/organization/' +
        notice.inclusion.organization.externalId +
        '/settings?tab=policies',
      identity.origin,
    ).toString();
    if (pageUrl.length > MAX_EMAIL_URL_LENGTH) return 'failed';

    const serverTitle = SERVER_TITLES[fromPrismaMcpServer(server)];
    const template: LaunchEmailTemplate = 'generic-template';
    const events = buildEmailEvents({
      template,
      occurredAt: now.toISOString(),
      recipients: [
        {
          email: recipientEmail,
          ...(notice.recipient.name === null
            ? {}
            : { name: notice.recipient.name }),
        },
      ],
      data: {
        templateKey: ORGANIZATION_NOTICE_TEMPLATE_KEY,
        templateDataJson: JSON.stringify({
          organizationName: boundedDisplayName(
            notice.inclusion.organization.name,
            'Your organization',
          ),
          memberName: boundedDisplayName(user.name, 'An organization member'),
          clientName: boundedDisplayName(clientName, 'An outside agent'),
          serverTitle,
          verified,
          pageUrl,
        }),
        businessKey: `${notice.inclusion.externalId}:${notice.recipient.externalId}`,
      },
    });
    if (events.length === 0) return 'failed';

    for (const event of events) {
      const result = await submitEmailEvent(event);
      if (result.status !== 'accepted') return 'failed';
    }

    const marked =
      await prisma.agentConnectionOrganizationNoticeDelivery.updateMany({
        where: { id: deliveryId, deliveredAt: null },
        data: { deliveredAt: now },
      });
    return marked.count === 1 ? 'delivered' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Fan out first-inclusion notices, then deliver due owner emails once. */
export async function runOrganizationAgentNoticeSweep(input: {
  now: Date;
  batchSize: number;
}): Promise<SweepCounts> {
  const counts: SweepCounts = {
    fannedOut: 0,
    delivered: 0,
    failed: 0,
    dropped: 0,
    exhausted: 0,
  };
  const batchSize =
    Number.isSafeInteger(input.batchSize) && input.batchSize > 0
      ? input.batchSize
      : 0;

  for (let index = 0; index < batchSize; index += 1) {
    try {
      if (!(await fanOutOneInclusion(input.now))) break;
      counts.fannedOut += 1;
    } catch {
      counts.failed += 1;
      break;
    }
  }

  if (batchSize > 0) {
    try {
      counts.exhausted =
        await prisma.agentConnectionOrganizationNoticeDelivery.count({
          where: {
            deliveredAt: null,
            attempts: { gte: MAX_DELIVERY_ATTEMPTS },
          },
        });
    } catch {
      counts.failed += 1;
    }

    let claimed: ClaimedDelivery[] = [];
    try {
      claimed = await claimDueDeliveries(input.now, batchSize);
    } catch {
      counts.failed += 1;
    }

    for (const item of claimed) {
      const outcome = await deliverOne(
        item.id,
        item.recipientUserId,
        input.now,
      );
      if (outcome === 'delivered') counts.delivered += 1;
      else if (outcome === 'dropped') counts.dropped += 1;
      else {
        counts.failed += 1;
        if (item.attempts >= MAX_DELIVERY_ATTEMPTS) counts.exhausted += 1;
      }
    }
  }

  log.info('Organization agent notice sweep completed', counts);
  return counts;
}

export type OrganizationAgentNoticesResult =
  | SweepCounts
  | { skipped: 'disabled' };

/**
 * The scheduled organization agent notice job, called by the
 * `external-agents/organization-notices` route and the scheduler (CAN-7962).
 * Queued notices wait, unconsumed, while the feature is off.
 */
export async function runOrganizationAgentNotices(
  now: Date,
): Promise<OrganizationAgentNoticesResult> {
  if (!(await isMcpServerEnabledForEnvironment())) {
    return { skipped: 'disabled' };
  }
  return runOrganizationAgentNoticeSweep({ now, batchSize: 100 });
}
