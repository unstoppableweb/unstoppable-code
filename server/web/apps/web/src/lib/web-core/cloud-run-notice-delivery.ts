// ---------------------------------------------------------------------------
// Delivers a cloud run's notices to its person (CAN-6355, plan CP-40).
//
// A personal run tells its owner. An organization's run tells the person who
// started it while they still belong to the organization; one nobody started
// (a schedule's) has no one to tell yet. Each notice is a push through the account's run notifications,
// unscoped: a cloud run belongs to no desktop space. A run that waits on its
// person or failed is also emailed once the push policy admitted the notice,
// and it holds its own email claim under an hourly ceiling. Both open the run
// on the web Workflows page.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { MAX_EMAIL_URL_LENGTH } from '@canopy/email-events';
import type { WorkerPipelineExecution } from '@canopy/protocol/canopy-core';
import { publicAppBaseUrl } from '@/lib/billing/billing-page-path';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import type { EmailRecipient } from '@/lib/email/email-service';
import { loggerFor } from '@/lib/logger';
import { taskTitleFromSummary, type PushCopy } from '@/lib/push/push-copy';
import type { PushCategory } from '@/lib/push/push-policy';
import { workflowRunHref } from '@/components/workflows/web-workflows-paths';
import {
  admitRunLifecycleEmail,
  formatRunDuration,
  sendRunLifecyclePush,
  type RunLifecyclePush,
  type RunLifecyclePushOutcome,
} from '@/lib/push/run-lifecycle-notifier';
import {
  cloudRunAttentionOf,
  cloudRunBlockedReasonOf,
  type CloudRunAttention,
  type CloudRunBlockedReason,
  type CloudRunNotice,
  type CloudRunNotifier,
} from './cloud-run-notifications';
import { reportedView } from './cloud-run-projection';
import type {
  WebCoreExecutionEventRecord,
  WebCoreOperationView,
} from './run-records';

const log = loggerFor('cloud-run-notifications');

/** The email template that tells a person a cloud run needs them. */
export const CLOUD_RUN_EMAIL_TEMPLATE_KEY = 'cloud-run-attention';
/** The push `type` a cloud run's notices carry, beside the chats' types. */
export const CLOUD_RUN_PUSH_TYPE = 'cloud_run';

const WORKFLOW_NAME_FALLBACK = 'Workflow';

/**
 * The most UTF-8 bytes a push's title and body each carry. FCM refuses a
 * message over 4 KB, and the iOS payload repeats the copy beside the
 * notification, so a step's notification (up to 4,096 characters of body)
 * is clipped to leave room for both copies and the data.
 */
const PUSH_TITLE_MAX_BYTES = 160;
const PUSH_BODY_MAX_BYTES = 768;

const utf8 = new TextEncoder();

/** `text` within `maxBytes` of UTF-8, clipped on a character with an ellipsis. */
export function clipUtf8(text: string, maxBytes: number): string {
  if (utf8.encode(text).length <= maxBytes) return text;
  const ellipsis = '…';
  let budget = maxBytes - utf8.encode(ellipsis).length;
  let clipped = '';
  for (const character of text) {
    budget -= utf8.encode(character).length;
    if (budget < 0) break;
    clipped += character;
  }
  return `${clipped.trimEnd()}${ellipsis}`;
}

/**
 * The run's absolute web link, open over the web Workflows page's Runs list
 * (CAN-6341); null without a configured public origin.
 */
export function cloudRunWebUrl(
  baseUrl: string | null,
  executionId: string,
): string | null {
  if (baseUrl === null) return null;
  const url = `${baseUrl}${workflowRunHref(executionId)}`;
  return url.length <= MAX_EMAIL_URL_LENGTH ? url : null;
}

/** The principal a cloud run's notices go to; null when no person is its. */
export function cloudRunRecipientOf(run: WebCoreOperationView): string | null {
  const { owner } = run.record;
  if (owner.kind === 'principal')
    return owner.id.startsWith('user:') ? owner.id : null;
  return run.initiatorId?.startsWith('user:') === true ? run.initiatorId : null;
}

/** The workflow's name, one line and short enough for a push. */
function workflowName(execution: WorkerPipelineExecution): string {
  return taskTitleFromSummary(execution.name) ?? WORKFLOW_NAME_FALLBACK;
}

const BLOCKED_HEADINGS = {
  sign_in: 'Sign in to continue',
  usage_limit: 'Usage limit hit',
  attention: 'Workflow needs attention',
} as const satisfies Record<CloudRunBlockedReason, string>;

function headingOf(
  attention: CloudRunAttention,
  execution: WorkerPipelineExecution,
): string {
  switch (attention) {
    case 'needs_input':
      return 'Workflow needs input';
    case 'blocked':
      return BLOCKED_HEADINGS[cloudRunBlockedReasonOf(execution)];
    case 'run_failed':
      return 'Workflow failed';
    case 'run_completed':
      return 'Workflow completed';
  }
}

function durationOf(execution: WorkerPipelineExecution): string | null {
  if (execution.completedAt === null) return null;
  const ms =
    Date.parse(execution.completedAt) - Date.parse(execution.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? formatRunDuration(ms) : null;
}

/**
 * Heading / workflow / detail, as a chat's run push is. With no detail the
 * workflow moves into the body, so neither platform shows an empty line. A
 * step's notification is its own title and body.
 */
export function cloudRunPushCopy(notice: CloudRunNotice): PushCopy {
  if (notice.kind === 'step') {
    const title = notice.title.trim();
    const body = notice.body.trim();
    return {
      title: clipUtf8(
        title.length > 0 ? title : WORKFLOW_NAME_FALLBACK,
        PUSH_TITLE_MAX_BYTES,
      ),
      body: clipUtf8(
        body.length > 0 ? body : WORKFLOW_NAME_FALLBACK,
        PUSH_BODY_MAX_BYTES,
      ),
    };
  }
  const { attention, execution } = notice;
  const name = workflowName(execution);
  const detail =
    attention === 'run_failed' || attention === 'run_completed'
      ? durationOf(execution)
      : null;
  const title = headingOf(attention, execution);
  return detail === null
    ? { title, body: name }
    : { title, subtitle: name, body: detail };
}

/** The push category and dedupe key of a notice. */
function claimOf(
  executionId: string,
  notice: CloudRunNotice,
): { readonly category: PushCategory; readonly dedupeKey: string } {
  if (notice.kind === 'step')
    return {
      category: 'run_notification',
      dedupeKey: `cloud_run_notification:${executionId}:${notice.sourceEventId}`,
    };
  // A run ends once, so its end is keyed by the run alone; each pause by the
  // report that paused it.
  return notice.attention === 'run_failed' ||
    notice.attention === 'run_completed'
    ? {
        category: notice.attention,
        dedupeKey: `cloud_run:${executionId}:${notice.attention}`,
      }
    : {
        category: notice.attention,
        dedupeKey: `cloud_run:${executionId}:${notice.attention}:${notice.sourceEventId}`,
      };
}

/** What the email template renders for a run that needs its person. */
export interface CloudRunEmailData {
  readonly kind: 'needs_input' | 'blocked' | 'failed';
  /** Set for `blocked` only. */
  readonly reason?: CloudRunBlockedReason;
  readonly workflowName: string;
  readonly runUrl: string;
}

export function cloudRunEmailData(
  notice: CloudRunNotice,
  runUrl: string,
): CloudRunEmailData | null {
  if (notice.kind !== 'transition') return null;
  const name = workflowName(notice.execution);
  switch (notice.attention) {
    case 'needs_input':
      return { kind: 'needs_input', workflowName: name, runUrl };
    case 'blocked':
      return {
        kind: 'blocked',
        reason: cloudRunBlockedReasonOf(notice.execution),
        workflowName: name,
        runUrl,
      };
    case 'run_failed':
      return { kind: 'failed', workflowName: name, runUrl };
    case 'run_completed':
      return null;
  }
}

/** A push the policy let through, or that only found nowhere to deliver. */
function admitted(outcome: RunLifecyclePushOutcome): boolean {
  return (
    outcome.outcome === 'sent' ||
    (outcome.outcome === 'suppressed' && outcome.reason === 'delivery_skipped')
  );
}

export interface CloudRunNotifierDeps {
  readonly run: (executionId: string) => Promise<WebCoreOperationView | null>;
  readonly latestReport: (
    executionId: string,
  ) => Promise<WebCoreExecutionEventRecord | null>;
  /** Whether the user can still see the organization's runs. */
  readonly member: (userId: number, organizationId: string) => Promise<boolean>;
  /** The person a principal names, when they still have an account. */
  readonly person: (principalId: string) => Promise<{
    readonly userId: number;
    readonly email: EmailRecipient | null;
  } | null>;
  readonly push: (push: RunLifecyclePush) => Promise<RunLifecyclePushOutcome>;
  /** Claims the notice's email under the email ceiling; false to skip it. */
  readonly admitEmail: (push: RunLifecyclePush) => Promise<boolean>;
  readonly email: (
    recipient: EmailRecipient,
    data: CloudRunEmailData,
    businessKey: string,
  ) => Promise<void>;
  readonly baseUrl: () => string | null;
}

export function createCloudRunNotifier(
  deps: CloudRunNotifierDeps,
): CloudRunNotifier {
  return {
    async attention(executionId) {
      const execution = reportedView(
        await deps.latestReport(executionId),
      )?.execution;
      return execution === undefined ? null : cloudRunAttentionOf(execution);
    },
    async deliver(executionId, notice) {
      const { category, dedupeKey } = claimOf(executionId, notice);
      try {
        const run = await deps.run(executionId);
        const principal = run === null ? null : cloudRunRecipientOf(run);
        const found = principal === null ? null : await deps.person(principal);
        const { owner } = run?.record ?? {};
        // An organization's run tells the person who started it only while
        // they can still see the organization's runs.
        const person =
          found !== null &&
          owner?.kind === 'organization' &&
          !(await deps.member(found.userId, owner.id))
            ? null
            : found;
        if (person === null) {
          log.info('Cloud run notice has no recipient', {
            executionId,
            category,
          });
          return;
        }
        const url = cloudRunWebUrl(deps.baseUrl(), executionId);
        const push: RunLifecyclePush = {
          userId: person.userId,
          dedupeKey,
          category,
          // One thread and one replaceable notification per run.
          clientWorktreeId: `cloud-run:${executionId}`,
          clientChatId: executionId,
          ...cloudRunPushCopy(notice),
          data: {
            type: CLOUD_RUN_PUSH_TYPE,
            category,
            executionId,
            ...(url === null ? {} : { url }),
          },
        };
        const outcome = await deps.push(push);
        const email = url === null ? null : cloudRunEmailData(notice, url);
        if (email === null || person.email === null || !admitted(outcome))
          return;
        // A push that found no device keeps no claim, so the email takes its
        // own under the email ceiling.
        if (!(await deps.admitEmail(push))) return;
        await deps.email(person.email, email, dedupeKey);
      } catch (error) {
        log.warn('Cloud run notice failed', {
          executionId,
          category,
          error,
        });
      }
    },
  };
}

const sendTransactionalEmail = makeTransactionalEmailSender({ log });

/** The production notifier: the run records, the account's push and email. */
export const WEB_CORE_CLOUD_RUN_NOTIFIER: CloudRunNotifier =
  createCloudRunNotifier({
    run: async (executionId) =>
      (await import('./run-records')).getWebCoreOperation(executionId),
    latestReport: async (executionId) =>
      (await import('./run-records')).latestWebCoreRunReport(executionId),
    member: async (userId, organizationId) => {
      const [{ prisma }, { visibleMembershipWhere }] = await Promise.all([
        import('@/lib/prisma'),
        import('@/lib/teams/personal-organization'),
      ]);
      // As the run reads decide it: a visible membership of the run's
      // organization, never a Personal or deleted one.
      return (
        (await prisma.organizationUser.count({
          where: {
            AND: [
              visibleMembershipWhere(userId),
              { organization: { externalId: organizationId } },
            ],
          },
        })) > 0
      );
    },
    person: async (principalId) => {
      const externalId = z.uuid().safeParse(principalId.slice('user:'.length));
      if (!externalId.success) return null;
      const { prisma } = await import('@/lib/prisma');
      const user = await prisma.user.findUnique({
        where: { externalId: externalId.data },
        select: { id: true, email: true, name: true, status: true },
      });
      if (user === null || user.status !== 'ACTIVE') return null;
      const address = user.email?.trim();
      const name = user.name?.trim();
      return {
        userId: user.id,
        email: address ? { email: address, ...(name ? { name } : {}) } : null,
      };
    },
    push: (push) => sendRunLifecyclePush(push),
    admitEmail: (push) => admitRunLifecycleEmail(push),
    email: (recipient, data, businessKey) =>
      sendTransactionalEmail('generic-template', [recipient], {
        templateKey: CLOUD_RUN_EMAIL_TEMPLATE_KEY,
        templateDataJson: JSON.stringify(data),
        businessKey,
      }),
    baseUrl: publicAppBaseUrl,
  });
