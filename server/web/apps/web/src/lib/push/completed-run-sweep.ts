import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { RUN_SHARE_ID_SUFFIX } from '@canopy/protocol/telemetry';
import { Prisma } from '../../../generated/client';
import {
  ATTENTION_STALE_MS,
  COMPLETED_SWEEP_ATTEMPT_PREFIX,
  EMAIL_CLAIM_PREFIX,
  FRESHNESS_MS,
  LIFECYCLE_HOURLY_CEILING,
  PRESENCE_WINDOW_MS,
  PUSH_LOG_RETENTION_MS,
  SETTLE_MS,
  USER_HOURLY_WINDOW_MS,
  WAKE_GRACE_MS,
  type PushSuppressionReason,
} from '@/lib/push/push-policy';
import { latestPullRequestStatus, runPushCopy } from '@/lib/push/push-copy';
import { chatPushData } from '@/lib/push/chat-push-data';
import { turnReplyExcerpt } from '@/lib/push/reply-excerpt';
import { sendRunLifecyclePush } from '@/lib/push/run-lifecycle-notifier';

export { FRESHNESS_MS, SETTLE_MS };

export const SWEEP_BATCH_SIZE = 100;
export const SWEEP_MAX_BATCHES = 10;
export const SWEEP_TIME_BUDGET_MS = 20_000;
const PUSH_LOG_PRUNE_BATCH_SIZE = 1_000;

export interface CompletedRunSweepResult {
  scanned: number;
  notified: number;
  suppressed: number;
  truncated: boolean;
  pruned: number;
}

interface CompletedRunRow {
  id: number;
  externalId: string;
  clientTurnId: string;
  startedAt: Date | null;
  completedAt: Date | null;
  clientChatId: string | null;
  ownerUserId: number | null;
  createdByUserId: number;
  worktreeId: number;
  worktreeExternalId: string;
  sourceClientWorktreeId: string;
  branchName: string;
  userActiveAt: Date | null;
  worktreeSummary: string | null;
  sourceRelayDeviceId: string | null;
  workspaceName: string;
}

const logger = loggerFor('run-attention-sweep');
const CHAT_EVENT_TYPES = ['WORKTREE_CHAT', 'STANDALONE_CHAT'] as const;
const CHAT_EVENT_TYPE_LITERALS = Prisma.join(
  CHAT_EVENT_TYPES.map((eventType) => Prisma.raw(`'${eventType}'`)),
);

function personChainSql(alias: 't' | 'newer'): Prisma.Sql {
  const turn = Prisma.raw(alias);
  return Prisma.sql`(
    ${turn}.turn_source IS NULL
    OR ${turn}.turn_source = 'PERSON'
    OR (
      ${turn}.turn_source = 'CONTINUATION'
      AND (
        SELECT root.turn_source
        FROM transcript_turns root
        WHERE root.worktree_id = ${turn}.worktree_id
          AND root.client_chat_id = ${turn}.client_chat_id
          AND root.event_type IN (${CHAT_EVENT_TYPE_LITERALS})
          AND root.client_pipeline_execution_id IS NULL
          AND root.turn_source IS DISTINCT FROM 'CONTINUATION'
          AND (
            root.started_at < ${turn}.started_at
            OR (root.started_at = ${turn}.started_at AND root.id < ${turn}.id)
          )
        ORDER BY root.started_at DESC, root.id DESC
        LIMIT 1
      ) IS DISTINCT FROM 'AGENT'
    )
  )`;
}

function completedRunDedupeKey(row: CompletedRunRow): string {
  return `run_completed:${row.sourceClientWorktreeId}:${row.clientTurnId}`;
}

function completedRunAttemptKey(row: CompletedRunRow): string {
  return `${COMPLETED_SWEEP_ATTEMPT_PREFIX}${row.sourceClientWorktreeId}:${row.clientTurnId}`;
}

function isExplicitRunShareCopy(row: CompletedRunRow): boolean {
  return row.sourceClientWorktreeId.endsWith(`-${RUN_SHARE_ID_SUFFIX}`);
}

async function recordCompletedRunAttempt(
  row: CompletedRunRow,
  now: Date,
): Promise<void> {
  const userId = row.ownerUserId ?? row.createdByUserId;
  const dedupeKey = completedRunAttemptKey(row);
  try {
    await prisma.pushNotificationLog.upsert({
      where: { userId_dedupeKey: { userId, dedupeKey } },
      create: { userId, dedupeKey, createdAt: now, updatedAt: now },
      update: { updatedAt: now },
    });
  } catch (error) {
    logger.error('Failed to record completed-run sweep attempt', {
      turnId: row.externalId,
      error,
    });
  }
}

async function pruneExpiredPushLogs(
  now: Date,
  sweepStartedAt: number,
): Promise<number> {
  const expired = await prisma.pushNotificationLog.findMany({
    where: {
      createdAt: { lt: new Date(now.getTime() - PUSH_LOG_RETENTION_MS) },
      NOT: { dedupeKey: { startsWith: 'run_failed:' } },
    },
    select: { id: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: PUSH_LOG_PRUNE_BATCH_SIZE,
  });
  if (
    expired.length === 0 ||
    Date.now() - sweepStartedAt >= SWEEP_TIME_BUDGET_MS
  ) {
    return 0;
  }
  const deleted = await prisma.pushNotificationLog.deleteMany({
    where: { id: { in: expired.map((row) => row.id) } },
  });
  return deleted.count;
}

export async function runCompletedRunSweep(
  now: Date = new Date(),
): Promise<CompletedRunSweepResult> {
  const startedAt = Date.now();
  const freshnessCutoff = new Date(now.getTime() - FRESHNESS_MS);
  const settleCutoff = new Date(now.getTime() - SETTLE_MS);
  const attentionCutoff = new Date(now.getTime() - ATTENTION_STALE_MS);
  const wakeGraceCutoff = new Date(now.getTime() - WAKE_GRACE_MS);
  const hourlyCutoff = new Date(now.getTime() - USER_HOURLY_WINDOW_MS);
  const pruned = await pruneExpiredPushLogs(now, startedAt);

  let scanned = 0;
  let notified = 0;
  let suppressed = 0;
  let truncated = false;
  const processedTurnIds: number[] = [];

  sweep: for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch += 1) {
    if (Date.now() - startedAt >= SWEEP_TIME_BUDGET_MS) {
      truncated = true;
      break;
    }
    const processedPredicate =
      processedTurnIds.length > 0
        ? Prisma.sql`AND t.id NOT IN (${Prisma.join(processedTurnIds)})`
        : Prisma.empty;
    const rows = await prisma.$queryRaw<CompletedRunRow[]>`
      SELECT
        t.id,
        t.external_id AS "externalId",
        t.client_turn_id AS "clientTurnId",
        t.started_at AS "startedAt",
        t.completed_at AS "completedAt",
        t.client_chat_id AS "clientChatId",
        t.owner_user_id AS "ownerUserId",
        t.created_by_user_id AS "createdByUserId",
        t.worktree_id AS "worktreeId",
        w.external_id AS "worktreeExternalId",
        w.source_client_local_id AS "sourceClientWorktreeId",
        w.branch_name AS "branchName",
        w.user_active_at AS "userActiveAt",
        w.summary AS "worktreeSummary",
        w.source_relay_device_id AS "sourceRelayDeviceId",
        ws.name AS "workspaceName"
      FROM transcript_turns t
      JOIN worktrees w ON w.id = t.worktree_id
      JOIN workspaces ws ON ws.id = w.workspace_id
      WHERE t.status = 'SUCCESS'
        AND t.completed_at >= ${freshnessCutoff}
        AND t.completed_at <= ${settleCutoff}
        AND t.client_chat_id IS NOT NULL
        AND t.client_pipeline_execution_id IS NULL
        AND w.source_client_local_id IS NOT NULL
        -- Explicit Share run ingests materialize USER-owned transcript copies.
        -- They are not independent completions and use a frozen namespace.
        AND w.source_client_local_id NOT LIKE ${`%-${RUN_SHARE_ID_SUFFIX}`}
        AND t.event_type IN (${CHAT_EVENT_TYPE_LITERALS})
        -- Only work a person is waiting on (see personChainSql). A turn
        -- another agent, an automation or a fork started never pushes on
        -- completion, and a turn that armed a watcher or wakeup for its own
        -- chat is not the end of its work, unless no continuation has come
        -- within the grace period (the watcher was cancelled or never fired).
        AND (NOT t.awaiting_wake OR t.completed_at <= ${wakeGraceCutoff})
        AND ${personChainSql('t')}
        AND (
          w.user_active_at IS NULL
          OR w.user_active_at <= t.completed_at - (${PRESENCE_WINDOW_MS}::bigint * INTERVAL '1 millisecond')
        )
        AND NOT EXISTS (
          SELECT 1
          FROM chat_attention_states active_attention
          WHERE active_attention.worktree_id = t.worktree_id
            AND active_attention.client_chat_id = t.client_chat_id
            AND active_attention.state::text <> 'CLEAR'
            AND active_attention.updated_at >= ${attentionCutoff}
            AND (
              t.started_at IS NULL
              OR active_attention.updated_at >= t.started_at
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM notification_recipient_handoffs legacy_receipt
          LEFT JOIN notification_space_replica_aliases incoming_alias
            ON incoming_alias.user_id = COALESCE(t.owner_user_id, t.created_by_user_id)
            AND incoming_alias.worktree_id = w.id
          LEFT JOIN notification_space_replica_aliases prior_alias
            ON prior_alias.user_id = incoming_alias.user_id
            AND prior_alias.notification_space_id = incoming_alias.notification_space_id
          LEFT JOIN worktrees prior_replica ON prior_replica.id = prior_alias.worktree_id
          WHERE legacy_receipt.user_id = COALESCE(t.owner_user_id, t.created_by_user_id)
            AND legacy_receipt.handoff_state <> 'PENDING'
            -- Indexed by notification_recipient_completed_receipts_idx.
            AND (legacy_receipt.occurrence_identity::jsonb)->>2
              = CONCAT('run_completed:', t.client_turn_id)
            AND legacy_receipt.occurrence_identity::jsonb = jsonb_build_array(
              COALESCE(t.owner_user_id, t.created_by_user_id),
              COALESCE(prior_replica.external_id, w.external_id),
              CONCAT('run_completed:', t.client_turn_id),
              'push'::text,
              'account'::text
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM notification_space_replica_aliases alias
          JOIN space_notification_event_decisions decision
            ON decision.notification_space_id = alias.notification_space_id
          WHERE alias.user_id = COALESCE(t.owner_user_id, t.created_by_user_id)
            AND alias.worktree_id = w.id
            AND decision.channel = 'push' AND decision.target = 'account'
            AND (decision.outcome <> 'eligible' OR decision.handoff_state <> 'PENDING')
            AND decision.occurrence_identity::jsonb ->> 1 = CONCAT('run_completed:', t.client_turn_id)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM push_notification_logs exact_log
          WHERE exact_log.user_id = COALESCE(t.owner_user_id, t.created_by_user_id)
            AND exact_log.dedupe_key = CONCAT(
              'run_completed:',
              w.source_client_local_id,
              ':',
              t.client_turn_id
            )
        )
        AND (
          SELECT COUNT(*)
          FROM push_notification_logs hourly_log
          WHERE hourly_log.user_id = COALESCE(t.owner_user_id, t.created_by_user_id)
            AND hourly_log.created_at >= ${hourlyCutoff}
            AND hourly_log.dedupe_key NOT LIKE ${`${COMPLETED_SWEEP_ATTEMPT_PREFIX}%`}
            AND hourly_log.dedupe_key NOT LIKE ${`${EMAIL_CLAIM_PREFIX}%`}
        ) < ${LIFECYCLE_HOURLY_CEILING}
        AND NOT EXISTS (
          SELECT 1
          FROM transcript_turns newer
          WHERE newer.worktree_id = t.worktree_id
            AND newer.client_chat_id IS NOT DISTINCT FROM t.client_chat_id
            AND newer.client_pipeline_execution_id IS NULL
            AND newer.event_type IN (${CHAT_EVENT_TYPE_LITERALS})
            -- An agent's message after a person's turn does not replace it:
            -- that later turn never pushes, so the person's would be lost.
            AND ${personChainSql('newer')}
            AND (
              newer.started_at > t.started_at
              OR (newer.started_at = t.started_at AND newer.id > t.id)
            )
        )
        ${processedPredicate}
      ORDER BY (
        SELECT attempt_log.updated_at
        FROM push_notification_logs attempt_log
        WHERE attempt_log.user_id = COALESCE(t.owner_user_id, t.created_by_user_id)
          AND attempt_log.dedupe_key = CONCAT(
            ${COMPLETED_SWEEP_ATTEMPT_PREFIX}::text,
            w.source_client_local_id,
            ':',
            t.client_turn_id
          )
      ) ASC NULLS FIRST, t.completed_at ASC, t.id ASC
      LIMIT ${SWEEP_BATCH_SIZE + 1}`;
    const hasMore = rows.length > SWEEP_BATCH_SIZE;
    const page: CompletedRunRow[] = rows
      .slice(0, SWEEP_BATCH_SIZE)
      .filter((row) => !isExplicitRunShareCopy(row));
    if (page.length === 0) {
      break;
    }
    processedTurnIds.push(...page.map((row) => row.id));

    for (const row of page) {
      if (Date.now() - startedAt >= SWEEP_TIME_BUDGET_MS) {
        truncated = true;
        break sweep;
      }
      scanned += 1;
      let reason: PushSuppressionReason | null = null;
      const clientChatId = row.clientChatId;
      const completedAt = row.completedAt;
      if (clientChatId === null || completedAt === null) {
        reason = 'not_eligible';
      } else if (
        row.userActiveAt !== null &&
        row.userActiveAt > new Date(completedAt.getTime() - PRESENCE_WINDOW_MS)
      ) {
        reason = 'presence';
      } else {
        const attention = await prisma.chatAttentionState.findUnique({
          where: {
            worktreeId_clientChatId: {
              worktreeId: row.worktreeId,
              clientChatId,
            },
          },
          select: { state: true, updatedAt: true },
        });
        if (
          attention !== null &&
          attention.state !== 'CLEAR' &&
          attention.updatedAt >= attentionCutoff &&
          (row.startedAt === null || attention.updatedAt >= row.startedAt)
        ) {
          reason = 'attention_active';
        }
      }

      if (reason !== null || clientChatId === null) {
        suppressed += 1;
        await recordCompletedRunAttempt(row, now);
        logger.info('Completed-run push decision', {
          category: 'run_completed',
          turnId: row.externalId,
          suppressionReason: reason ?? 'not_eligible',
        });
        continue;
      }

      try {
        const copy = runPushCopy({
          heading: 'Finished',
          projectName: row.workspaceName,
          worktreeSummary: row.worktreeSummary,
          branchName: row.branchName,
          facts: [await latestPullRequestStatus(row.worktreeId)],
          detail: await turnReplyExcerpt(row.id),
        });
        const outcome = await sendRunLifecyclePush(
          {
            userId: row.ownerUserId ?? row.createdByUserId,
            occurrence: {
              worktreeExternalId: row.worktreeExternalId,
              occurrenceId: `run_completed:${row.clientTurnId}`,
              occurredAt: (completedAt ?? new Date()).toISOString(),
            },
            dedupeKey: completedRunDedupeKey(row),
            category: 'run_completed',
            clientWorktreeId: row.sourceClientWorktreeId,
            clientChatId,
            ...copy,
            data: chatPushData({
              type: 'run_completed',
              worktreeId: row.worktreeExternalId,
              clientChatId,
              computerId: row.sourceRelayDeviceId,
            }),
          },
          now,
        );
        if (outcome.outcome === 'sent') {
          notified += 1;
        } else {
          suppressed += 1;
          await recordCompletedRunAttempt(row, now);
        }
        logger.info('Completed-run push decision', {
          category: 'run_completed',
          turnId: row.externalId,
          suppressionReason:
            outcome.outcome === 'suppressed' ? outcome.reason : null,
        });
      } catch (error) {
        suppressed += 1;
        await recordCompletedRunAttempt(row, now);
        logger.error('Failed to send run_completed push notification', {
          turnId: row.externalId,
          error,
        });
      }
    }

    if (!hasMore) {
      break;
    }
    truncated = batch === SWEEP_MAX_BATCHES - 1;
  }

  const result = {
    scanned,
    notified,
    suppressed,
    truncated,
    pruned,
  };
  logger.info('Run attention sweep completed', result);
  return result;
}
