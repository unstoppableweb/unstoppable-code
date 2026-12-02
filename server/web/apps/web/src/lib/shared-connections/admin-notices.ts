import 'server-only';
import { publicAppBaseUrl } from '@/lib/billing/billing-page-path';
import { EMAIL_SUBMIT_MAX_TIMEOUT_MS } from '@/lib/email/email-transport';
import {
  currentEmailDeliveryMode,
  submitEmailEvent,
} from '@/lib/email/email-transport-composition';
import {
  buildEmailEvents,
  makeTransactionalEmailSender,
  normalizeRecipients,
} from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';
import { prisma, type RootPrismaClient } from '@/lib/prisma';
import { isUniqueConstraintError } from '@/lib/prisma-serializable';

// ---------------------------------------------------------------------------
// What an organization's owners and admins are told about its shared
// connections by email (CAN-6252, CAN-6253). Something queues a notice when
// an admin is needed; the MCP connections refresh sweep sends them.
//
// - `scheduledWriteRefused`: the proxy refused a scheduled run's write its
//   automation wasn't allowed. Once a day per connection, project and tool,
//   so a run that fails every hour doesn't flood anyone.
// - `memberDeparted`: a scheduled run's claim was refused because the person
//   who set it up is no longer on the project. Once per person and project
//   since they last started using its shared connections.
// - `connectionNeedsSignIn`: an organization connection needs a new sign-in.
//   Once per expiry: per connection since its last successful sign-in.
// ---------------------------------------------------------------------------

const log = loggerFor('shared-connections/admin-notices');

export type SharedConnectionAdminNoticeKind =
  | 'scheduledWriteRefused'
  | 'memberDeparted'
  | 'connectionNeedsSignIn';

/** The email-worker generic template each kind is sent with. */
export const SHARED_CONNECTION_NOTICE_TEMPLATE_KEY =
  'shared-connection-admin-notice' as const;

const DEDUPE_MS = 24 * 60 * 60_000;
const MAX_ATTEMPTS = 8;
const INITIAL_RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 24 * 60 * 60_000;

const clip = (text: string, max: number): string =>
  text.length <= max ? text : text.slice(0, max);

export interface SharedConnectionAdminNoticeInput {
  readonly organizationId: number;
  readonly kind: SharedConnectionAdminNoticeKind;
  /** Null for a notice about a person, not one connection. */
  readonly connection: { readonly id: number; readonly name: string } | null;
  readonly project: {
    readonly trackedWorkspaceId: number;
    readonly name: string;
  } | null;
  readonly userId: number | null;
  readonly tool: string | null;
}

/**
 * Queues a notice unless the same one was already queued: in the last day,
 * or since `since` when given. Never throws: a notice that can't be queued
 * must not change what the call does.
 */
export async function queueSharedConnectionAdminNotice(
  notice: SharedConnectionAdminNoticeInput,
  now: Date = new Date(),
  options: {
    /** Counts a notice queued since this moment as the same one. */
    readonly since?: Date;
    readonly db?: RootPrismaClient;
  } = {},
): Promise<void> {
  const db = options.db ?? prisma;
  // A departure is about one person; the other kinds merge people.
  const perPerson = notice.kind === 'memberDeparted';
  const key = JSON.stringify([
    notice.organizationId,
    notice.kind,
    notice.connection?.id ?? null,
    notice.project?.trackedWorkspaceId ?? null,
    notice.tool,
    perPerson ? notice.userId : null,
  ]);
  const since = options.since ?? new Date(now.getTime() - DEDUPE_MS);
  try {
    // The check and the insert hold one lock per notice, so refusals that
    // arrive together queue one notice, not one each.
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`shared-connection-notice:${key}`}, 0))`;
      const recent = await tx.sharedConnectionAdminNotice.findFirst({
        where: {
          organizationId: notice.organizationId,
          kind: notice.kind,
          connectionId: notice.connection?.id ?? null,
          trackedWorkspaceId: notice.project?.trackedWorkspaceId ?? null,
          tool: notice.tool,
          ...(perPerson ? { userId: notice.userId } : {}),
          createdAt: { gte: since },
        },
        select: { id: true },
      });
      if (recent) return;
      const person =
        notice.userId === null
          ? null
          : await tx.user.findUnique({
              where: { id: notice.userId },
              select: { name: true },
            });
      await tx.sharedConnectionAdminNotice.create({
        data: {
          organizationId: notice.organizationId,
          kind: notice.kind,
          connectionId: notice.connection?.id ?? null,
          connectionName: clip(notice.connection?.name ?? '', 256),
          trackedWorkspaceId: notice.project?.trackedWorkspaceId ?? null,
          projectName: notice.project ? clip(notice.project.name, 256) : null,
          userId: notice.userId,
          personName: person?.name ? clip(person.name, 256) : null,
          tool: notice.tool === null ? null : clip(notice.tool, 256),
        },
      });
    });
  } catch (error) {
    log.warn('Shared connection admin notice not queued', {
      kind: notice.kind,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * Queues `connectionNeedsSignIn` for every organization connection that
 * needs a new sign-in and hasn't had one since it was last signed in
 * (CAN-6253), a bounded batch per run. Called by the MCP connections
 * refresh cron before it sends notices.
 */
export async function queueSharedConnectionExpiryNotices(
  options: {
    readonly now?: Date;
    readonly batchSize?: number;
    readonly db?: RootPrismaClient;
  } = {},
): Promise<{ queued: number }> {
  const db = options.db ?? prisma;
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 200;
  let queued = 0;
  let after = 0;
  // Pages forward by id, so connections already told about (which stay
  // REAUTH_REQUIRED until someone reconnects them) never hold up a later
  // expiry. A run queues at most a batch, reading a page at a time until it
  // has or every expired connection was read.
  while (queued < batchSize) {
    const page = await db.mcpConnection.findMany({
      where: {
        ownerType: 'ORGANIZATION',
        status: 'REAUTH_REQUIRED',
        ownerOrganization: { deletedAt: null },
        id: { gt: after },
      },
      orderBy: { id: 'asc' },
      take: batchSize,
      select: {
        id: true,
        ownerOrganizationId: true,
        displayName: true,
        label: true,
        connectedAt: true,
        adminNotices: {
          where: { kind: 'connectionNeedsSignIn' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true },
        },
      },
    });
    for (const row of page) {
      after = row.id;
      if (row.ownerOrganizationId === null) continue;
      // The sign-in that expired: a notice from before it was about another.
      const since = row.connectedAt ?? new Date(0);
      const last = row.adminNotices[0]?.createdAt;
      if (last !== undefined && last.getTime() >= since.getTime()) continue;
      await queueSharedConnectionAdminNotice(
        {
          organizationId: row.ownerOrganizationId,
          kind: 'connectionNeedsSignIn',
          connection: { id: row.id, name: row.label ?? row.displayName },
          project: null,
          userId: null,
          tool: null,
        },
        now,
        { since, db },
      );
      queued += 1;
      if (queued >= batchSize) break;
    }
    if (page.length < batchSize) break;
  }
  return { queued };
}

export interface SharedConnectionNoticeEmail {
  readonly recipients: readonly { email: string; name?: string }[];
  readonly data: Readonly<Record<string, string>>;
  readonly businessKey: string;
}

/** The template data each kind needs, or null for an unknown kind. */
function noticeData(notice: {
  readonly kind: string;
  readonly connectionName: string;
  readonly projectName: string | null;
  readonly personName: string | null;
  readonly tool: string | null;
}): Record<string, string> | null {
  const projectName = notice.projectName ?? 'a project';
  const personName = notice.personName ?? 'Someone';
  switch (notice.kind) {
    case 'scheduledWriteRefused':
      return {
        kind: notice.kind,
        connectionName: notice.connectionName,
        projectName,
        personName,
        toolName: notice.tool ?? 'a tool',
      };
    case 'memberDeparted':
      return { kind: notice.kind, projectName, personName };
    case 'connectionNeedsSignIn':
      return { kind: notice.kind, connectionName: notice.connectionName };
    default:
      return null;
  }
}

interface NoticeForEmail {
  readonly externalId: string;
  readonly kind: string;
  readonly connectionName: string;
  readonly projectName: string | null;
  readonly personName: string | null;
  readonly tool: string | null;
  readonly organization: {
    readonly externalId: string;
    readonly name: string;
  };
}

/**
 * The template data every message for a notice carries, whichever path sends
 * it, or null for an unknown kind.
 */
function noticeTemplateData(
  notice: NoticeForEmail,
  baseUrl: string,
): Record<string, string> | null {
  const data = noticeData(notice);
  if (data === null) return null;
  return {
    ...data,
    organizationName: notice.organization.name,
    pageUrl: `${baseUrl}/organization/${encodeURIComponent(notice.organization.externalId)}/settings?tab=integrations`,
  };
}

/** The email for a notice, or null when it has no one to go to. */
export function sharedConnectionNoticeEmail(
  notice: NoticeForEmail,
  admins: readonly { email: string | null; name: string | null }[],
  baseUrl: string,
): SharedConnectionNoticeEmail | null {
  const recipients = admins.flatMap((admin) => {
    const email = admin.email?.trim();
    if (!email) return [];
    const name = admin.name?.trim();
    return [{ email, ...(name ? { name } : {}) }];
  });
  const data = noticeTemplateData(notice, baseUrl);
  if (recipients.length === 0 || data === null) return null;
  return {
    recipients,
    data,
    businessKey: `shared-connection-notice:${notice.externalId}`,
  };
}

/** An organization owner or admin a notice may go to. */
export interface SharedConnectionNoticeAdmin {
  readonly id: number;
  readonly externalId: string;
  readonly email: string | null;
  readonly name: string | null;
}

/** One address a notice goes to, and every admin who shares it. */
export interface SharedConnectionNoticeRecipient {
  /** The admin the message and its ledger row are for: the lowest id. */
  readonly representative: SharedConnectionNoticeAdmin & { email: string };
  /** Whether any admin with this address already has a ledger row. */
  readonly served: boolean;
}

/**
 * The addresses a notice goes to under a synchronous transport (CAN-8123):
 * admins whose address survives `normalizeRecipients`, one entry per
 * normalized address. The representative and the served state don't depend
 * on query order, so a retry never re-sends to an address already served.
 * Sorted by address.
 */
export function sharedConnectionNoticeRecipients(
  admins: readonly SharedConnectionNoticeAdmin[],
  servedUserIds: ReadonlySet<number>,
): SharedConnectionNoticeRecipient[] {
  const byAddress = new Map<
    string,
    {
      representative: SharedConnectionNoticeAdmin & { email: string };
      served: boolean;
    }
  >();
  for (const admin of admins) {
    const email = admin.email?.trim();
    if (!email) continue;
    const name = admin.name?.trim();
    const [normalized] = normalizeRecipients([
      { email, ...(name ? { name } : {}) },
    ]);
    if (normalized === undefined) continue;
    const served = servedUserIds.has(admin.id);
    const existing = byAddress.get(normalized.email);
    if (existing === undefined) {
      byAddress.set(normalized.email, {
        representative: { ...admin, email },
        served,
      });
      continue;
    }
    if (admin.id < existing.representative.id) {
      existing.representative = { ...admin, email };
    }
    existing.served ||= served;
  }
  return [...byAddress.keys()].sort().flatMap((address) => {
    const recipient = byAddress.get(address);
    return recipient === undefined ? [] : [recipient];
  });
}

const sendEmail = makeTransactionalEmailSender({ log, requireDelivery: true });

/**
 * A run stops starting new messages before its claims' shortest backoff ends,
 * so a later sweep can't pick a notice up mid-run. The window is measured from
 * the sweep's start, when every claim's backoff starts, not from each notice's
 * turn. Each submit finishes within `EMAIL_SUBMIT_MAX_TIMEOUT_MS`.
 */
const PER_RECIPIENT_SEND_WINDOW_MS =
  INITIAL_RETRY_MS - 2 * EMAIL_SUBMIT_MAX_TIMEOUT_MS;

/**
 * `served` when every address is now served; `incomplete` when one is still
 * missing; `stop` when the sweep must not start another notice this run (the
 * send window ended or the server is unreachable).
 */
type PerRecipientOutcome = 'served' | 'incomplete' | 'stop';

/**
 * Sends a notice one message per address (CAN-8123), skipping addresses a
 * ledger row says were served, and records each address served. Used under a
 * synchronous transport, where a multi-recipient send stops at its first
 * failure, so retrying the whole event would re-send to admins already served.
 */
async function deliverNoticePerRecipient(
  notice: { readonly id: number; readonly externalId: string },
  recipients: readonly SharedConnectionNoticeRecipient[],
  data: Readonly<Record<string, string>>,
  now: Date,
  deadline: number,
): Promise<PerRecipientOutcome> {
  let complete = true;
  for (const { representative, served } of recipients) {
    if (served) continue;
    if (Date.now() > deadline) return 'stop';
    let events: ReturnType<typeof buildEmailEvents>;
    try {
      events = buildEmailEvents({
        template: 'generic-template',
        recipients: [
          {
            email: representative.email,
            ...(representative.name?.trim()
              ? { name: representative.name.trim() }
              : {}),
          },
        ],
        data: {
          templateKey: SHARED_CONNECTION_NOTICE_TEMPLATE_KEY,
          templateDataJson: JSON.stringify(data),
          businessKey: `shared-connection-notice:${notice.externalId}:${representative.externalId}`,
        },
        occurredAt: now.toISOString(),
      });
    } catch (error) {
      log.warn('Shared connection admin notice email invalid', {
        noticeId: notice.externalId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      complete = false;
      continue;
    }
    const [event] = events;
    if (event === undefined) {
      complete = false;
      continue;
    }
    const result = await submitEmailEvent(event);
    if (result.status !== 'accepted') {
      const reason = result.status === 'failed' ? result.reason : 'disabled';
      log.warn('Shared connection admin notice email not sent', {
        noticeId: notice.externalId,
        eventId: event.eventId,
        reason,
      });
      complete = false;
      // The server refused this address; the others may still be served.
      if (reason === 'rejected') continue;
      // The server is unreachable: stop the run, rather than wait out every
      // address and claim further notices for nothing.
      return 'stop';
    }
    try {
      await prisma.sharedConnectionAdminNoticeDelivery.create({
        data: {
          noticeId: notice.id,
          recipientUserId: representative.id,
          deliveredAt: now,
        },
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        // The message went out but isn't recorded: the next attempt may
        // repeat this one message (at-least-once).
        log.warn('Shared connection admin notice delivery not recorded', {
          noticeId: notice.externalId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
        complete = false;
      }
    }
  }
  return complete ? 'served' : 'incomplete';
}

/**
 * Sends the notices that are due to the organization's owners and admins, a
 * bounded batch per run, retrying with backoff. Called by the MCP
 * connections refresh cron.
 *
 * Under a synchronous transport (SMTP, console) each address gets its own
 * message and a ledger row once accepted, so a retry sends only to the
 * addresses still missing (at-least-once per address). Under the queued
 * transport the notice is one event, which the queue retries.
 */
export async function runSharedConnectionAdminNoticeSweep(
  options: { readonly now?: Date; readonly batchSize?: number } = {},
): Promise<{ delivered: number; failed: number; dropped: number }> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 50;
  const counts = { delivered: 0, failed: 0, dropped: 0 };
  const baseUrl = publicAppBaseUrl();
  if (baseUrl === null) return counts;
  const perRecipient = currentEmailDeliveryMode() === 'synchronous';
  const sendDeadline = Date.now() + PER_RECIPIENT_SEND_WINDOW_MS;
  const due = await prisma.sharedConnectionAdminNotice.findMany({
    where: {
      deliveredAt: null,
      attempts: { lt: MAX_ATTEMPTS },
      nextAttemptAt: { lte: now },
    },
    orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
    take: batchSize,
    select: {
      id: true,
      externalId: true,
      attempts: true,
      kind: true,
      connectionName: true,
      projectName: true,
      personName: true,
      tool: true,
      deliveries: { select: { recipientUserId: true } },
      organization: {
        select: {
          externalId: true,
          name: true,
          deletedAt: true,
          users: {
            where: { role: { in: ['OWNER', 'ADMIN'] } },
            select: {
              user: {
                select: { id: true, externalId: true, email: true, name: true },
              },
            },
          },
        },
      },
    },
  });
  let stopped = false;
  for (const notice of due) {
    // Past the send window, or with the server unreachable, leave the rest
    // unclaimed so they stay due for the next run without spending an attempt.
    if (perRecipient && (stopped || Date.now() > sendDeadline)) break;
    // Claim the attempt first, so a crash mid-send retries later instead of
    // sending twice in this run.
    const claimed = await prisma.sharedConnectionAdminNotice.updateMany({
      where: { id: notice.id, deliveredAt: null, attempts: notice.attempts },
      data: {
        attempts: notice.attempts + 1,
        nextAttemptAt: new Date(
          now.getTime() +
            Math.min(INITIAL_RETRY_MS * 2 ** notice.attempts, MAX_RETRY_MS),
        ),
      },
    });
    if (claimed.count !== 1) continue;
    const admins = notice.organization.users.map(({ user }) => user);
    if (perRecipient) {
      const data =
        notice.organization.deletedAt === null
          ? noticeTemplateData(notice, baseUrl)
          : null;
      // The admin set is re-read each run: one added since the last attempt
      // gets the notice, one removed or demoted no longer holds it open.
      const recipients = sharedConnectionNoticeRecipients(
        admins,
        new Set(notice.deliveries.map((row) => row.recipientUserId)),
      );
      if (data === null || recipients.length === 0) {
        await prisma.sharedConnectionAdminNotice.update({
          where: { id: notice.id },
          data: { deliveredAt: now },
        });
        counts.dropped += 1;
        continue;
      }
      const outcome = await deliverNoticePerRecipient(
        notice,
        recipients,
        data,
        now,
        sendDeadline,
      );
      if (outcome === 'served') {
        await prisma.sharedConnectionAdminNotice.update({
          where: { id: notice.id },
          data: { deliveredAt: now },
        });
        counts.delivered += 1;
      } else {
        counts.failed += 1;
        stopped = outcome === 'stop';
      }
      continue;
    }
    const email =
      notice.organization.deletedAt === null
        ? sharedConnectionNoticeEmail(notice, admins, baseUrl)
        : null;
    if (email === null) {
      await prisma.sharedConnectionAdminNotice.update({
        where: { id: notice.id },
        data: { deliveredAt: now },
      });
      counts.dropped += 1;
      continue;
    }
    try {
      await sendEmail('generic-template', [...email.recipients], {
        templateKey: SHARED_CONNECTION_NOTICE_TEMPLATE_KEY,
        templateDataJson: JSON.stringify(email.data),
        businessKey: email.businessKey,
      });
      await prisma.sharedConnectionAdminNotice.update({
        where: { id: notice.id },
        data: { deliveredAt: now },
      });
      counts.delivered += 1;
    } catch {
      counts.failed += 1;
    }
  }
  return counts;
}
