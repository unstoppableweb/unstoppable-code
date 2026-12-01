import type { TelemetryAttention } from '@canopy/protocol/telemetry';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { SharedResourceOwnerData } from '@/lib/shared-resources/shared-resource-auth';
import type { Prisma } from '../../../generated/client';
import { runPushCopy, type PushCopy } from '@/lib/push/push-copy';
import { sendRunLifecyclePush } from '@/lib/push/run-lifecycle-notifier';
import { classifyCandidate, type PushCategory } from '@/lib/push/push-policy';
import { chatPushData } from '@/lib/push/chat-push-data';

const logger = loggerFor('attention-notifier');

export interface AttentionWorktreeContext {
  worktreeId: number;
  clientWorktreeId: string;
  sourceClientWorktreeId: string;
  worktreeExternalId: string;
  workspaceName: string;
  branchName: string;
  worktreeSummary: string | null;
  /** Relay device id stored on the worktree after this upload's upsert. */
  sourceRelayDeviceId: string | null;
}

export interface AttentionTransition {
  attentionStateId: number;
  userId: number;
  category: Extract<PushCategory, 'needs_input' | 'blocked'>;
  reason: TelemetryAttention['reason'];
  since: Date;
  detail?: string;
  clientChatId: string;
  worktreeExternalId: string;
  sourceClientWorktreeId: string;
  workspaceName: string;
  branchName: string;
  worktreeSummary: string | null;
  sourceRelayDeviceId: string | null;
}

const STATE_TO_DB = {
  needs_input: 'NEEDS_INPUT',
  blocked: 'BLOCKED',
  clear: 'CLEAR',
} as const;

const REASON_TO_DB = {
  tool_approval: 'TOOL_APPROVAL',
  ask_user: 'ASK_USER',
  plan_review: 'PLAN_REVIEW',
  pipeline_input: 'PIPELINE_INPUT',
  usage_limit: 'USAGE_LIMIT',
  auth_required: 'AUTH_REQUIRED',
  error: 'ERROR',
} as const;

function attentionCopy(transition: AttentionTransition): PushCopy {
  const suffix = (() => {
    switch (transition.reason) {
      case 'tool_approval':
        return 'Needs your approval';
      case 'ask_user':
        return 'Agent has a question';
      case 'plan_review':
        return 'Plan ready for review';
      case 'pipeline_input':
        return 'Workflow needs input';
      case 'usage_limit':
        return 'Usage limit hit';
      case 'auth_required':
        return 'Sign in to continue';
      case 'error':
        return 'Run needs attention';
    }
  })();
  const showDetail =
    transition.detail &&
    transition.reason !== 'plan_review' &&
    transition.reason !== 'auth_required';
  return runPushCopy({
    workspaceName: transition.workspaceName,
    heading: suffix,
    worktreeSummary: transition.worktreeSummary,
    branchName: transition.branchName,
    details: [showDetail ? transition.detail : null],
  });
}

/** Persist last-write-wins attention and return only new blocking edges. */
export async function persistAttentionUpdates(
  tx: Prisma.TransactionClient,
  userId: number,
  ownerData: SharedResourceOwnerData,
  context: AttentionWorktreeContext,
  updates: readonly TelemetryAttention[],
): Promise<AttentionTransition[]> {
  const transitions: AttentionTransition[] = [];
  // Ingest batches are snapshots, not an event log. If a client coalesces an
  // enter+clear pair into one request, only the final state may notify.
  const latestByChat = new Map<string, TelemetryAttention>();
  for (const update of updates) {
    latestByChat.set(update.clientChatId, update);
  }
  for (const update of latestByChat.values()) {
    const existing = await tx.chatAttentionState.findUnique({
      where: {
        worktreeId_clientChatId: {
          worktreeId: context.worktreeId,
          clientChatId: update.clientChatId,
        },
      },
      select: { state: true, reason: true, since: true, notifiedAt: true },
    });
    const state = STATE_TO_DB[update.state];
    const reason = REASON_TO_DB[update.reason];
    const since = new Date(update.since);
    const category = classifyCandidate({ attentionState: update.state });
    const enteringBlocking =
      category !== null &&
      (existing === null ||
        existing.state === 'CLEAR' ||
        existing.state !== state ||
        existing.reason !== reason ||
        existing.since.getTime() !== since.getTime());
    const shouldNotify =
      category !== null && (enteringBlocking || existing?.notifiedAt === null);
    const persisted = await tx.chatAttentionState.upsert({
      where: {
        worktreeId_clientChatId: {
          worktreeId: context.worktreeId,
          clientChatId: update.clientChatId,
        },
      },
      create: {
        worktreeId: context.worktreeId,
        clientChatId: update.clientChatId,
        state,
        reason,
        since,
        notifiedAt: null,
        createdByUserId: userId,
        ...ownerData,
      },
      update: {
        state,
        reason,
        since,
        ...(state === 'CLEAR' || enteringBlocking ? { notifiedAt: null } : {}),
      },
      select: { id: true },
    });
    if (
      shouldNotify &&
      (category === 'needs_input' || category === 'blocked')
    ) {
      transitions.push({
        attentionStateId: persisted.id,
        userId: ownerData.ownerUserId ?? userId,
        category,
        reason: update.reason,
        since,
        detail: update.detail,
        clientChatId: update.clientChatId,
        worktreeExternalId: context.worktreeExternalId,
        sourceClientWorktreeId: context.sourceClientWorktreeId,
        workspaceName: context.workspaceName,
        branchName: context.branchName,
        worktreeSummary: context.worktreeSummary,
        sourceRelayDeviceId: context.sourceRelayDeviceId,
      });
    }
  }
  return transitions;
}

export async function notifyAttentionTransitions(
  transitions: readonly AttentionTransition[],
): Promise<void> {
  // Higher-priority attention categories get first access to the shared rate
  // ceiling when one ingest carries several transitions.
  const ordered = [...transitions].sort((left, right) =>
    left.category === right.category
      ? 0
      : left.category === 'needs_input'
        ? -1
        : 1,
  );
  for (const transition of ordered) {
    try {
      const copy = attentionCopy(transition);
      const outcome = await sendRunLifecyclePush({
        userId: transition.userId,
        occurrence: {
          worktreeExternalId: transition.worktreeExternalId,
          occurrenceId: JSON.stringify([
            'attention',
            transition.clientChatId,
            transition.reason,
            transition.since.toISOString(),
          ]),
          occurredAt: transition.since.toISOString(),
        },
        dedupeKey: `attention:${transition.sourceClientWorktreeId}:${transition.clientChatId}:${transition.reason}:${transition.since.toISOString()}`,
        category: transition.category,
        clientWorktreeId: transition.sourceClientWorktreeId,
        clientChatId: transition.clientChatId,
        ...copy,
        data: chatPushData({
          type: transition.category,
          worktreeId: transition.worktreeExternalId,
          clientChatId: transition.clientChatId,
          computerId: transition.sourceRelayDeviceId,
        }),
      });
      if (outcome.outcome === 'sent') {
        await prisma.chatAttentionState.updateMany({
          where: {
            id: transition.attentionStateId,
            state: STATE_TO_DB[transition.category],
            since: transition.since,
          },
          data: { notifiedAt: new Date() },
        });
      }
    } catch (error) {
      logger.error('Failed to send attention push notification', {
        attentionStateId: transition.attentionStateId,
        category: transition.category,
        error,
      });
      throw error;
    }
  }
}
