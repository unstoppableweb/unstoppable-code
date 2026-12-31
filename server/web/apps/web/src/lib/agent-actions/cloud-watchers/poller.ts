import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentChatWatcherTarget } from '@canopy/agent-actions';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { textOfConversationContent } from '@/lib/cloud/conversation-content';
import type {
  ConversationSnapshot,
  ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import type {
  CloudCoreMessage,
  CloudCoreSessionDetail,
} from '@/lib/cloud/core-wire';
import {
  isTerminalChatSessionStatus,
  terminalChatSessionStatus,
  type TerminalChatSessionStatus,
} from '@/lib/cloud/cloud-session-status';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { isCloudAgentActionsEnabledForBrowserUser } from '@/lib/feature-flags/cloud-agent-actions';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  CloudAgentWatcherStatus,
  CloudProvisioningState,
  Prisma,
} from '../../../../generated/client';
import {
  CloudAgentWatcherDeliveryError,
  deliverCloudAgentWatcher,
  type CloudAgentWatcherFired,
  type CloudAgentWatcherFiredEvent,
  type CloudAgentWatcherOutcome,
  type CloudPipelineWatcherFiredEvent,
  type CloudProjectChatStartedEvent,
  type CloudScheduledWakeupFiredEvent,
} from './delivery';
import { observeCloudRun, type RunWatchProgress } from './run-observation';
import {
  CLOUD_AGENT_WATCHER_MESSAGE_WINDOW,
  isConversationSnapshot,
  isLiveCoreSession,
  isTerminalTurn,
  latestMessageSequence,
  latestTurn,
  CLOUD_CHAT_WATCHER_TRIGGER,
  CLOUD_PIPELINE_WATCHER_TRIGGER,
  CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER,
  CLOUD_SCHEDULED_WAKEUP_TRIGGER,
  isCloudChatTurnWatcherTrigger,
  storedWatcherTargets,
  type CloudChatTurnWatcherTrigger,
} from './service';

const logger = loggerFor('agent-actions/cloud-watchers');

export const CLOUD_AGENT_WATCHER_POLL_BUDGET_MS = 45_000;
export const CLOUD_AGENT_WATCHER_LEASE_MS = 60_000;
export const CLOUD_AGENT_WATCHER_MAX_DELIVERY_ATTEMPTS = 5;
export const CLOUD_AGENT_WATCHER_RECHECK_MS = 30_000;
export const CLOUD_AGENT_WATCHER_PAUSED_MS = 5 * 60_000;
const DELIVERY_BACKOFF_BASE_MS = 30_000;
const CORE_ERROR_RECHECK_MS = 60_000;
const FINAL_MESSAGE_MAX_CHARS = 8_000;

export interface ClaimedCloudAgentWatcher {
  readonly id: number;
  readonly externalId: string;
  readonly ownerUserId: number;
  readonly destinationChatExternalId: string;
  readonly workspaceExternalId: string;
  readonly trigger: string;
  readonly targetChatExternalId: string | null;
  readonly targetOperationId: string | null;
  readonly targetPipelineId: string | null;
  readonly armedAt: Date | null;
  readonly targetTerminalStatuses: readonly string[];
  readonly reportedPauseKeys: readonly string[];
  readonly trackedRunIds: readonly string[];
  readonly targetWorktreeExternalId: string | null;
  readonly baselineStateVersion: string | null;
  readonly baselineTurnId: string | null;
  readonly baselineSessionStatus: string | null;
  readonly baselineQueueOrder: string | null;
  readonly baselineUnfinishedTurnIds: readonly string[];
  readonly boundClientRequestId: string | null;
  readonly boundMessageSequence: string | null;
  readonly boundScanPosition: string | null;
  readonly boundHistoryCursor: string | null;
  readonly boundReplySequence: string | null;
  readonly startedAfter: Date | null;
  readonly excludedChatExternalIds: readonly string[];
  readonly wakeupDelaySeconds: number | null;
  readonly wakeupDueAt: Date | null;
  readonly label: string | null;
  readonly followUpInstruction: string | null;
  readonly status: CloudAgentWatcherStatus;
  readonly attempts: number;
  readonly firedAt: Date | null;
  readonly leaseOwner: string;
  readonly armGeneration: number;
  readonly deliveryCount: number;
  readonly firedEvent: unknown;
}

export type CloudAgentWatcherDisposition =
  | 'delivered'
  | 'retry'
  | 'failed'
  | 'rescheduled'
  | 'paused'
  | 'superseded'
  | 'released';

export const CLOUD_AGENT_WATCHER_POLL_COUNTS = [
  'expired',
  'claimed',
  'delivered',
  'retry',
  'failed',
  'rescheduled',
  'paused',
  'superseded',
  'released',
] as const;

export type CloudAgentWatcherPollResult = Readonly<
  Record<(typeof CLOUD_AGENT_WATCHER_POLL_COUNTS)[number], number>
>;

export interface CloudAgentWatcherPollOptions {
  readonly now?: Date;
  readonly limit?: number;
  readonly leaseOwner?: string;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

function bounded(signal: AbortSignal | undefined): {
  readonly signal?: AbortSignal;
} {
  return signal === undefined ? {} : { signal };
}

export async function expireCloudAgentWatchers(now: Date): Promise<number> {
  const expired = await prisma.cloudAgentWatcher.updateMany({
    where: { status: CloudAgentWatcherStatus.ACTIVE, expiresAt: { lte: now } },
    data: { status: CloudAgentWatcherStatus.EXPIRED, updatedAt: now },
  });
  return expired.count;
}

export async function claimCloudAgentWatchers(
  now: Date,
  limit: number,
  leaseOwner: string,
): Promise<ClaimedCloudAgentWatcher[]> {
  if (limit <= 0) return [];
  const leaseExpiresAt = new Date(now.getTime() + CLOUD_AGENT_WATCHER_LEASE_MS);
  return prisma.$transaction(
    async (tx): Promise<ClaimedCloudAgentWatcher[]> => tx.$queryRaw<
      ClaimedCloudAgentWatcher[]
    >`
    WITH candidates AS (
      SELECT w.id FROM cloud_agent_watchers w
      WHERE w.status IN ('ACTIVE', 'FIRING')
        AND w.next_check_at <= ${now}
        AND (w.lease_expires_at IS NULL OR w.lease_expires_at <= ${now})
      ORDER BY w.next_check_at ASC, w.id ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${limit}
    )
    UPDATE cloud_agent_watchers w
    SET lease_owner = ${leaseOwner}, lease_expires_at = ${leaseExpiresAt}, updated_at = ${now}
    FROM candidates WHERE w.id = candidates.id
    RETURNING w.id, w.external_id AS "externalId", w.owner_user_id AS "ownerUserId",
      w.destination_chat_external_id AS "destinationChatExternalId",
      w.workspace_external_id AS "workspaceExternalId", w.trigger,
      w.target_chat_external_id AS "targetChatExternalId",
      w.target_operation_id AS "targetOperationId",
      w.target_pipeline_id AS "targetPipelineId",
      w.armed_at AS "armedAt",
      COALESCE(w.target_terminal_statuses, ARRAY[]::VARCHAR[]) AS "targetTerminalStatuses",
      COALESCE(w.reported_pause_keys, ARRAY[]::VARCHAR[]) AS "reportedPauseKeys",
      COALESCE(w.tracked_run_ids::text[], ARRAY[]::TEXT[]) AS "trackedRunIds",
      w.target_worktree_external_id AS "targetWorktreeExternalId",
      w.baseline_state_version::text AS "baselineStateVersion",
      w.baseline_turn_id AS "baselineTurnId",
      w.baseline_session_status AS "baselineSessionStatus",
      w.baseline_queue_order::text AS "baselineQueueOrder",
      COALESCE(w.baseline_unfinished_turn_ids, ARRAY[]::VARCHAR[]) AS "baselineUnfinishedTurnIds",
      w.bound_client_request_id AS "boundClientRequestId",
      w.bound_message_sequence::text AS "boundMessageSequence",
      w.bound_scan_position::text AS "boundScanPosition",
      w.bound_history_cursor AS "boundHistoryCursor",
      w.bound_reply_sequence::text AS "boundReplySequence",
      w.started_after AS "startedAfter",
      COALESCE(w.excluded_chat_external_ids, ARRAY[]::UUID[])::text[] AS "excludedChatExternalIds",
      w.wakeup_delay_seconds AS "wakeupDelaySeconds", w.wakeup_due_at AS "wakeupDueAt",
      w.label, w.follow_up_instruction AS "followUpInstruction",
      w.status, w.attempts, w.fired_at AS "firedAt", w.lease_owner AS "leaseOwner",
      w.arm_generation AS "armGeneration", w.delivery_count AS "deliveryCount",
      w.fired_event AS "firedEvent"
  `,
  );
}

function outcomeOf(
  status: ConversationTurn['status'],
): CloudAgentWatcherOutcome {
  switch (status) {
    case 'COMPLETED':
      return 'completed';
    case 'FAILED':
      return 'failed';
    case 'INTERRUPTED':
      return 'interrupted';
    default:
      return 'cancelled';
  }
}

type FinalMessage = Pick<
  CloudAgentWatcherFiredEvent,
  'finalMessage' | 'finalMessageTruncated'
>;

function boundedFinalMessage(text: string | undefined): FinalMessage {
  const trimmed = text?.trim() ?? '';
  if (trimmed.length === 0) return {};
  return trimmed.length > FINAL_MESSAGE_MAX_CHARS
    ? {
        finalMessage: trimmed.slice(0, FINAL_MESSAGE_MAX_CHARS),
        finalMessageTruncated: true,
      }
    : { finalMessage: trimmed };
}

function finalMessageOf(
  messages: ConversationSnapshot['messages'],
  turn: ConversationTurn,
): FinalMessage {
  const message = [...messages]
    .reverse()
    .find(
      (entry) =>
        entry.turnId === turn.turnId &&
        entry.role === 'ASSISTANT' &&
        textOfConversationContent(entry.content).trim().length > 0,
    );
  return boundedFinalMessage(
    message === undefined
      ? undefined
      : textOfConversationContent(message.content),
  );
}

const TERMINAL_SESSION_OUTCOMES: Readonly<
  Record<TerminalChatSessionStatus, CloudAgentWatcherOutcome>
> = {
  COMPLETED: 'completed',
  STALE: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  CANCELED: 'cancelled',
  TIMED_OUT: 'interrupted',
  EXPIRED: 'interrupted',
  TERMINATED: 'interrupted',
};

function sessionOutcome(status: string): CloudAgentWatcherOutcome {
  const terminal = terminalChatSessionStatus(status);
  return terminal === null ? 'completed' : TERMINAL_SESSION_OUTCOMES[terminal];
}

function baselineWasLive(baseline: {
  sessionStatus?: string | null;
  turnId?: string | null;
}): boolean {
  const status = baseline.sessionStatus ?? null;
  if (status === null) return false;
  return isLiveCoreSession({
    id: '',
    status,
    ...(baseline.turnId ? { activeTurnId: baseline.turnId } : {}),
  });
}

function hasText(message: CloudCoreMessage): boolean {
  return message.role === 'ASSISTANT' && message.text.trim().length > 0;
}

function newestFirst(
  messages: readonly CloudCoreMessage[],
): CloudCoreMessage[] {
  return [...messages].sort(
    (left, right) => (right.sequence ?? 0) - (left.sequence ?? 0),
  );
}

export function completedSessionAfterBaseline(
  session: CloudCoreSessionDetail,
  messages: readonly CloudCoreMessage[],
  baseline: {
    stateVersion: string | null;
    sessionStatus?: string | null;
    turnId?: string | null;
  },
): { outcome: CloudAgentWatcherOutcome; reply?: CloudCoreMessage } | null {
  if (isLiveCoreSession(session)) return null;
  const watermark = BigInt(baseline.stateVersion ?? '0');
  const newer = messages.filter(
    (message) => BigInt(message.sequence ?? 0) > watermark,
  );
  const reply = [...newer]
    .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
    .reverse()
    .find(
      (message) =>
        message.role === 'ASSISTANT' && message.text.trim().length > 0,
    );
  const ended =
    isTerminalChatSessionStatus(session.status) &&
    (newer.length > 0 ||
      !isTerminalChatSessionStatus(baseline.sessionStatus ?? null));
  if (reply !== undefined || ended) {
    return {
      outcome: sessionOutcome(session.status),
      ...(reply === undefined ? {} : { reply }),
    };
  }
  if (!baselineWasLive(baseline)) return null;
  const replies = newestFirst(messages).filter(hasText);
  const own =
    baseline.turnId == null
      ? undefined
      : replies.find((message) => message.sourceKey === baseline.turnId);
  const settled = own ?? replies[0];
  return {
    outcome: sessionOutcome(session.status),
    ...(settled === undefined ? {} : { reply: settled }),
  };
}

export function completedTurnAfterBaseline(
  snapshot: ConversationSnapshot,
  baseline: {
    stateVersion: string | null;
    finishedTurnId: string | null;
    queueOrder?: string | null;
    unfinishedTurnIds?: readonly string[];
    boundClientRequestId?: string | null;
  },
): ConversationTurn | null {
  const bound = baseline.boundClientRequestId ?? null;
  if (bound !== null) {
    const submitted = snapshot.turns.find(
      (turn) => turn.clientRequestId === bound,
    );
    return submitted !== undefined && isTerminalTurn(submitted)
      ? submitted
      : null;
  }
  if (
    baseline.stateVersion !== null &&
    BigInt(snapshot.stateVersion) <= BigInt(baseline.stateVersion)
  ) {
    return null;
  }
  if (
    snapshot.pendingTurnCount > 0 ||
    snapshot.turns.some((turn) => !isTerminalTurn(turn))
  ) {
    return null;
  }
  const queueOrder = baseline.queueOrder ?? null;
  if (queueOrder === null) {
    const latest = latestTurn(snapshot.turns);
    return latest === null || latest.turnId === baseline.finishedTurnId
      ? null
      : latest;
  }
  const unfinished = new Set(baseline.unfinishedTurnIds ?? []);
  return latestTurn(
    snapshot.turns.filter(
      (turn) =>
        unfinished.has(turn.turnId) ||
        BigInt(turn.queueOrder) > BigInt(queueOrder),
    ),
  );
}

export const CLOUD_AGENT_WATCHER_HISTORY_PAGES = 5;
const HISTORY_PAGE_LIMIT = 100;

type ConversationMessages = ConversationSnapshot['messages'];

type SearchProgress = Pick<
  Prisma.CloudAgentWatcherUpdateManyMutationInput,
  | 'boundMessageSequence'
  | 'boundScanPosition'
  | 'boundHistoryCursor'
  | 'boundReplySequence'
  | 'trackedRunIds'
  | 'reportedPauseKeys'
>;

type BoundTurnSearch =
  | {
      readonly kind: 'found';
      readonly turn: ConversationTurn;
      readonly messages: ConversationMessages;
    }
  | { readonly kind: 'waiting'; readonly progress: SearchProgress };

async function searchBoundTurn(
  accountId: string,
  sessionId: string,
  claim: ClaimedCloudAgentWatcher,
  bound: string,
  first: ConversationSnapshot,
  signal: AbortSignal | undefined,
): Promise<BoundTurnSearch> {
  const core = getCoreFacade();
  const own = first.turns.find((turn) => turn.clientRequestId === bound);
  if (own !== undefined) {
    return isTerminalTurn(own)
      ? { kind: 'found', turn: own, messages: first.messages }
      : { kind: 'waiting', progress: { boundHistoryCursor: null } };
  }
  let cursor =
    claim.boundHistoryCursor ??
    (first.hasMoreHistory ? first.historyCursor : null);
  const seen = new Set<string>();
  for (let pages = 0; pages < CLOUD_AGENT_WATCHER_HISTORY_PAGES; pages += 1) {
    if (cursor === null || seen.has(cursor)) {
      return { kind: 'waiting', progress: { boundHistoryCursor: null } };
    }
    seen.add(cursor);
    let page;
    try {
      page = await core.getAgentConversation(accountId, sessionId, {
        cursor,
        limit: HISTORY_PAGE_LIMIT,
        ...bounded(signal),
      });
    } catch (error) {
      if (error instanceof CoreApiError && error.status === 400) {
        return { kind: 'waiting', progress: { boundHistoryCursor: null } };
      }
      throw error;
    }
    if (isConversationSnapshot(page)) {
      return { kind: 'waiting', progress: { boundHistoryCursor: null } };
    }
    const found = page.turns.find((turn) => turn.clientRequestId === bound);
    if (found !== undefined && isTerminalTurn(found)) {
      return { kind: 'found', turn: found, messages: page.messages };
    }
    cursor = page.hasMoreHistory ? page.historyCursor : null;
  }
  return { kind: 'waiting', progress: { boundHistoryCursor: cursor } };
}

const MESSAGE_PAGE_LIMIT = 100;

type BoundMessageSearch =
  | { readonly kind: 'found'; readonly sequence: number }
  | { readonly kind: 'waiting'; readonly progress: SearchProgress };

async function searchBoundMessage(
  accountId: string,
  sessionId: string,
  claim: ClaimedCloudAgentWatcher,
  bound: string,
  latest: readonly CloudCoreMessage[],
  signal: AbortSignal | undefined,
): Promise<BoundMessageSearch> {
  const inWindow = latest.find((message) => message.clientRequestId === bound);
  if (inWindow?.sequence !== undefined) {
    return { kind: 'found', sequence: inWindow.sequence };
  }
  const core = getCoreFacade();
  let position = Number(claim.boundScanPosition ?? '0');
  for (let pages = 0; pages < CLOUD_AGENT_WATCHER_HISTORY_PAGES; pages += 1) {
    const page = await core.listMessages(accountId, sessionId, {
      direction: 'forward',
      after: position,
      limit: MESSAGE_PAGE_LIMIT,
      ...bounded(signal),
    });
    for (const message of page) {
      if (message.sequence === undefined) continue;
      if (message.clientRequestId === bound) {
        return { kind: 'found', sequence: message.sequence };
      }
      position = Math.max(position, message.sequence);
    }
    if (page.length < MESSAGE_PAGE_LIMIT) break;
  }
  return {
    kind: 'waiting',
    progress: { boundScanPosition: BigInt(position) },
  };
}

type BoundTurnRead =
  | { readonly kind: 'ended'; readonly reply: CloudCoreMessage | undefined }
  | { readonly kind: 'reading'; readonly progress: SearchProgress };

async function messageAt(
  accountId: string,
  sessionId: string,
  sequence: number,
  signal: AbortSignal | undefined,
): Promise<CloudCoreMessage | undefined> {
  const page = await getCoreFacade().listMessages(accountId, sessionId, {
    direction: 'forward',
    after: sequence - 1,
    limit: 1,
    ...bounded(signal),
  });
  return page.find((message) => message.sequence === sequence);
}

const ANSWERED_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'WAITING_FOR_USER',
  'OPEN',
  'COMPLETED',
]);

async function readBoundTurn(
  accountId: string,
  sessionId: string,
  claim: ClaimedCloudAgentWatcher,
  sequence: number,
  sessionStatus: string,
  signal: AbortSignal | undefined,
): Promise<BoundTurnRead> {
  const core = getCoreFacade();
  let position = Math.max(sequence, Number(claim.boundScanPosition ?? '0'));
  let newest: number | null =
    claim.boundReplySequence === null ? null : Number(claim.boundReplySequence);
  let newestRow: CloudCoreMessage | undefined;
  const ended = (
    reply: CloudCoreMessage | undefined,
    rule: 'last_turn' | 'unattributed',
  ): BoundTurnRead => {
    logger.info('cloud agent watcher read its bound turn', {
      watcherId: claim.externalId,
      rule,
    });
    return { kind: 'ended', reply };
  };
  let exhausted = false;
  for (
    let pages = 0;
    pages < CLOUD_AGENT_WATCHER_HISTORY_PAGES && !exhausted;
    pages += 1
  ) {
    const page = await core.listMessages(accountId, sessionId, {
      direction: 'forward',
      after: position,
      limit: MESSAGE_PAGE_LIMIT,
      ...bounded(signal),
    });
    const after = position;
    for (const message of [...page]
      .filter((entry) => (entry.sequence ?? 0) > after)
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))) {
      if (message.role === 'USER') return ended(undefined, 'unattributed');
      if (message.role === 'ASSISTANT' && message.sequence !== undefined) {
        newest = message.sequence;
        newestRow = message;
      }
      position = Math.max(position, message.sequence ?? position);
    }
    exhausted = page.length < MESSAGE_PAGE_LIMIT;
  }
  if (!exhausted) {
    return {
      kind: 'reading',
      progress: {
        boundMessageSequence: BigInt(sequence),
        boundScanPosition: BigInt(position),
        boundReplySequence: newest === null ? null : BigInt(newest),
      },
    };
  }
  if (!ANSWERED_SESSION_STATUSES.has(sessionStatus.toUpperCase())) {
    return ended(undefined, 'unattributed');
  }
  if (newest === null) return ended(undefined, 'last_turn');
  const reply =
    newestRow ?? (await messageAt(accountId, sessionId, newest, signal));
  if (
    reply === undefined ||
    (claim.baselineTurnId !== null && reply.sourceKey === claim.baselineTurnId)
  ) {
    return ended(undefined, 'unattributed');
  }
  return ended(hasText(reply) ? reply : undefined, 'last_turn');
}

interface TargetChatRow {
  readonly coreAgentSessionId: string;
  readonly coreContextAccountId: string;
  readonly protocolVersion: number;
}

async function findTargetChat(
  claim: ClaimedCloudAgentWatcher,
): Promise<TargetChatRow | null> {
  if (claim.targetChatExternalId === null) return null;
  const row = await prisma.cloudChat.findFirst({
    where: {
      externalId: claim.targetChatExternalId,
      archivedAt: null,
      purgedAt: null,
      workspace: { account: { userId: claim.ownerUserId } },
    },
    select: {
      coreAgentSessionId: true,
      protocolVersion: true,
      workspace: {
        select: { account: { select: { coreContextAccountId: true } } },
      },
    },
  });
  return row === null
    ? null
    : {
        coreAgentSessionId: row.coreAgentSessionId,
        coreContextAccountId: row.workspace.account.coreContextAccountId,
        protocolVersion: row.protocolVersion,
      };
}

type Observation =
  | { kind: 'fire'; event: CloudAgentWatcherFiredEvent }
  | { kind: 'wait'; progress?: SearchProgress }
  | { kind: 'unavailable' };

interface TargetMark {
  readonly live: boolean;
  readonly key: string;
}

interface SessionMark extends TargetMark {
  readonly session: CloudCoreSessionDetail;
}

async function readSessionMark(
  target: TargetChatRow,
  order: 'opening' | 'closing',
  signal: AbortSignal | undefined,
): Promise<SessionMark> {
  const core = getCoreFacade();
  const newest = async (): Promise<bigint> =>
    latestMessageSequence(
      await core.listMessages(
        target.coreContextAccountId,
        target.coreAgentSessionId,
        { limit: 1, direction: 'backward', ...bounded(signal) },
      ),
    );
  const status = (): Promise<CloudCoreSessionDetail> =>
    core.getAgentSession(
      target.coreContextAccountId,
      target.coreAgentSessionId,
      bounded(signal),
    );
  let session: CloudCoreSessionDetail;
  let sequence: bigint;
  if (order === 'opening') {
    sequence = await newest();
    session = await status();
  } else {
    session = await status();
    sequence = await newest();
  }
  return {
    session,
    live: isLiveCoreSession(session),
    key: [
      session.status.toUpperCase(),
      session.activeTurnId ?? '',
      sequence.toString(),
    ].join('|'),
  };
}

function conversationMark(
  session: CloudCoreSessionDetail,
  snapshot: ConversationSnapshot,
): TargetMark {
  return {
    live:
      isLiveCoreSession(session) ||
      snapshot.pendingTurnCount > 0 ||
      snapshot.turns.some((turn) => !isTerminalTurn(turn)),
    key: [
      session.status.toUpperCase(),
      session.activeTurnId ?? '',
      snapshot.sessionStatus,
      snapshot.stateVersion,
    ].join('|'),
  };
}

async function readConversationMark(
  target: TargetChatRow,
  signal: AbortSignal | undefined,
): Promise<TargetMark> {
  const core = getCoreFacade();
  const snapshot = await core.getAgentConversation(
    target.coreContextAccountId,
    target.coreAgentSessionId,
    { limit: 1, ...bounded(signal) },
  );
  const session = await core.getAgentSession(
    target.coreContextAccountId,
    target.coreAgentSessionId,
    bounded(signal),
  );
  return isConversationSnapshot(snapshot)
    ? conversationMark(session, snapshot)
    : { live: true, key: '' };
}

async function observeSettled(
  claim: ClaimedCloudAgentWatcher,
  reads: {
    readonly before: TargetMark;
    closing(): Promise<TargetMark>;
    readonly hold: Observation;
  },
  decide: () => Promise<Observation>,
): Promise<Observation> {
  if (reads.before.live) return reads.hold;
  const decision = await decide();
  if (decision.kind !== 'fire') return decision;
  const after = await reads.closing();
  if (!after.live && after.key === reads.before.key) return decision;
  logger.info('cloud agent watcher target moved while it was read', {
    watcherId: claim.externalId,
  });
  return reads.hold;
}

async function observeTarget(
  claim: ClaimedCloudAgentWatcher,
  identity: AgentChatWatcherTarget,
  now: Date,
  signal: AbortSignal | undefined,
): Promise<Observation> {
  const fire = (
    outcome: CloudAgentWatcherOutcome,
    status: string,
    detail: FinalMessage & { turnId?: string } = {},
  ): Observation => ({
    kind: 'fire',
    event: {
      scope: 'worktree',
      projectId: identity.workspaceId,
      worktreeId: identity.worktreeId,
      chatId: identity.chatId,
      outcome,
      status,
      receivedAt: now.toISOString(),
      ...detail,
    },
  });
  const target = await findTargetChat(claim);
  if (target === null) return fire('deleted', 'deleted');
  const core = getCoreFacade();
  try {
    if (target.protocolVersion !== 2) {
      const before = await readSessionMark(target, 'opening', signal);
      const closing = (): Promise<TargetMark> =>
        readSessionMark(target, 'closing', signal);
      const { session } = before;
      const bound = claim.boundClientRequestId;
      if (bound !== null) {
        let sequence =
          claim.boundMessageSequence === null
            ? null
            : Number(claim.boundMessageSequence);
        if (sequence === null) {
          const latest = await core.listMessages(
            target.coreContextAccountId,
            target.coreAgentSessionId,
            {
              limit: CLOUD_AGENT_WATCHER_MESSAGE_WINDOW,
              direction: 'backward',
              ...bounded(signal),
            },
          );
          const search = await searchBoundMessage(
            target.coreContextAccountId,
            target.coreAgentSessionId,
            claim,
            bound,
            latest,
            signal,
          );
          if (search.kind === 'waiting') {
            return { kind: 'wait', progress: search.progress };
          }
          sequence = search.sequence;
        }
        const found = sequence;
        return await observeSettled(
          claim,
          {
            before,
            closing,
            hold: {
              kind: 'wait',
              progress: { boundMessageSequence: BigInt(found) },
            },
          },
          async (): Promise<Observation> => {
            const read = await readBoundTurn(
              target.coreContextAccountId,
              target.coreAgentSessionId,
              claim,
              found,
              session.status,
              signal,
            );
            if (read.kind === 'reading') {
              return { kind: 'wait', progress: read.progress };
            }
            return fire(
              sessionOutcome(session.status),
              session.status,
              boundedFinalMessage(read.reply?.text),
            );
          },
        );
      }
      return await observeSettled(
        claim,
        { before, closing, hold: { kind: 'wait' } },
        async (): Promise<Observation> => {
          const messages = await core.listMessages(
            target.coreContextAccountId,
            target.coreAgentSessionId,
            {
              limit: CLOUD_AGENT_WATCHER_MESSAGE_WINDOW,
              direction: 'backward',
              ...bounded(signal),
            },
          );
          const completed = completedSessionAfterBaseline(session, messages, {
            stateVersion: claim.baselineStateVersion,
            sessionStatus: claim.baselineSessionStatus,
            turnId: claim.baselineTurnId,
          });
          if (completed === null) return { kind: 'wait' };
          return fire(
            completed.outcome,
            session.status,
            boundedFinalMessage(completed.reply?.text),
          );
        },
      );
    }
    const session = await core.getAgentSession(
      target.coreContextAccountId,
      target.coreAgentSessionId,
      bounded(signal),
    );
    const conversation = await core.getAgentConversation(
      target.coreContextAccountId,
      target.coreAgentSessionId,
      { limit: HISTORY_PAGE_LIMIT, ...bounded(signal) },
    );
    if (!isConversationSnapshot(conversation)) return { kind: 'unavailable' };
    if (claim.boundClientRequestId !== null) {
      const search = await searchBoundTurn(
        target.coreContextAccountId,
        target.coreAgentSessionId,
        claim,
        claim.boundClientRequestId,
        conversation,
        signal,
      );
      if (search.kind === 'waiting') {
        return { kind: 'wait', progress: search.progress };
      }
      return fire(outcomeOf(search.turn.status), search.turn.status, {
        turnId: search.turn.turnId,
        ...finalMessageOf(search.messages, search.turn),
      });
    }
    return await observeSettled(
      claim,
      {
        before: conversationMark(session, conversation),
        closing: () => readConversationMark(target, signal),
        hold: { kind: 'wait' },
      },
      (): Promise<Observation> => {
        const turn = completedTurnAfterBaseline(conversation, {
          stateVersion: claim.baselineStateVersion,
          finishedTurnId: claim.baselineTurnId,
          queueOrder: claim.baselineQueueOrder,
          unfinishedTurnIds: claim.baselineUnfinishedTurnIds,
          boundClientRequestId: claim.boundClientRequestId,
        });
        return Promise.resolve(
          turn === null
            ? { kind: 'wait' }
            : fire(outcomeOf(turn.status), turn.status, {
                turnId: turn.turnId,
                ...finalMessageOf(conversation.messages, turn),
              }),
        );
      },
    );
  } catch (error) {
    if (signal?.aborted === true) throw error;
    if (error instanceof CoreApiError && error.status === 404) {
      return fire('deleted', 'deleted');
    }
    logger.warn('cloud agent watcher target unavailable', {
      watcherId: claim.externalId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: 'unavailable' };
  }
}

async function updateClaimed(
  claim: ClaimedCloudAgentWatcher,
  data: Prisma.CloudAgentWatcherUpdateManyMutationInput,
  where: Prisma.CloudAgentWatcherWhereInput = {},
): Promise<boolean> {
  const updated = await prisma.cloudAgentWatcher.updateMany({
    where: { ...where, id: claim.id, leaseOwner: claim.leaseOwner },
    data,
  });
  return updated.count > 0;
}

export function releaseCloudAgentWatcher(
  claim: ClaimedCloudAgentWatcher,
  now: Date,
  data: Prisma.CloudAgentWatcherUpdateManyMutationInput,
): Promise<boolean> {
  return updateClaimed(claim, {
    leaseOwner: null,
    leaseExpiresAt: null,
    updatedAt: now,
    ...data,
  });
}

export function markCloudAgentWatcherFiring(
  claim: ClaimedCloudAgentWatcher,
  event:
    | CloudAgentWatcherFiredEvent
    | CloudPipelineWatcherFiredEvent
    | CloudProjectChatStartedEvent
    | CloudScheduledWakeupFiredEvent,
  now: Date,
  progress: SearchProgress = {},
): Promise<boolean> {
  return updateClaimed(
    claim,
    {
      ...progress,
      status: CloudAgentWatcherStatus.FIRING,
      firedAt: claim.firedAt ?? now,
      firedEvent: { ...event },
      updatedAt: now,
    },
    { status: { in: [...LIVE_STATUSES] } },
  );
}

async function reschedule(
  claim: ClaimedCloudAgentWatcher,
  now: Date,
  delayMs: number,
  progress: SearchProgress = {},
): Promise<CloudAgentWatcherDisposition | null> {
  const released = await releaseCloudAgentWatcher(claim, now, {
    ...progress,
    nextCheckAt: new Date(now.getTime() + delayMs),
  });
  return released ? null : 'superseded';
}

const firedEventSchema = z.object({
  scope: z.literal('worktree'),
  projectId: z.string(),
  worktreeId: z.string(),
  chatId: z.string(),
  outcome: z.enum([
    'completed',
    'failed',
    'interrupted',
    'cancelled',
    'deleted',
  ]),
  status: z.string(),
  turnId: z.string().optional(),
  receivedAt: z.string(),
  finalMessage: z.string().optional(),
  finalMessageTruncated: z.literal(true).optional(),
});

const firedRunEventSchema = z.object({
  scope: z.literal('global'),
  executionId: z.string(),
  pipelineId: z.string(),
  pipelineName: z.string(),
  status: z.enum(['paused', 'success', 'failure', 'cancelled', 'unavailable']),
  pendingPauseCount: z.number().int().optional(),
  pauseKey: z.string().optional(),
  error: z.string().optional(),
  errorTruncated: z.literal(true).optional(),
  completedAt: z.string().optional(),
  receivedAt: z.string(),
});

const firedStartEventSchema = z.object({
  scope: z.literal('project'),
  kind: z.literal('started'),
  projectId: z.string(),
  taskId: z.string(),
  chatId: z.string(),
  watched: z.object({ projectId: z.string(), taskId: z.string().optional() }),
  receivedAt: z.string(),
});

const firedWakeupEventSchema = z.object({
  kind: z.literal('wakeup'),
  delaySeconds: z.number().int(),
  scheduledFor: z.string(),
  receivedAt: z.string(),
});

function storedFiredEvent(
  claim: ClaimedCloudAgentWatcher,
): CloudAgentWatcherFired | null {
  if (claim.status !== CloudAgentWatcherStatus.FIRING) return null;
  if (claim.trigger === CLOUD_SCHEDULED_WAKEUP_TRIGGER) {
    const wakeup = firedWakeupEventSchema.safeParse(claim.firedEvent);
    return wakeup.success
      ? { trigger: CLOUD_SCHEDULED_WAKEUP_TRIGGER, event: wakeup.data }
      : null;
  }
  if (claim.trigger === CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER) {
    const started = firedStartEventSchema.safeParse(claim.firedEvent);
    if (!started.success) return null;
    const { watched, ...event } = started.data;
    return startFired({
      ...event,
      watched: {
        projectId: watched.projectId,
        ...(watched.taskId === undefined ? {} : { taskId: watched.taskId }),
      },
    });
  }
  if (claim.trigger === CLOUD_PIPELINE_WATCHER_TRIGGER) {
    const run = firedRunEventSchema.safeParse(claim.firedEvent);
    if (!run.success) return null;
    const {
      pendingPauseCount,
      pauseKey,
      error,
      errorTruncated,
      completedAt,
      ...event
    } = run.data;
    return {
      trigger: CLOUD_PIPELINE_WATCHER_TRIGGER,
      event: {
        ...event,
        ...(pendingPauseCount === undefined ? {} : { pendingPauseCount }),
        ...(pauseKey === undefined ? {} : { pauseKey }),
        ...(error === undefined ? {} : { error }),
        ...(errorTruncated === undefined ? {} : { errorTruncated }),
        ...(completedAt === undefined ? {} : { completedAt }),
      },
    };
  }
  const parsed = firedEventSchema.safeParse(claim.firedEvent);
  if (!parsed.success) return null;
  const { turnId, finalMessage, finalMessageTruncated, ...event } = parsed.data;
  return chatFired(chatTurnTrigger(claim), {
    ...event,
    ...(turnId === undefined ? {} : { turnId }),
    ...(finalMessage === undefined ? {} : { finalMessage }),
    ...(finalMessageTruncated === undefined ? {} : { finalMessageTruncated }),
  });
}

function chatTurnTrigger(
  claim: ClaimedCloudAgentWatcher,
): CloudChatTurnWatcherTrigger {
  return isCloudChatTurnWatcherTrigger(claim.trigger)
    ? claim.trigger
    : CLOUD_CHAT_WATCHER_TRIGGER;
}

function startFired(
  event: CloudProjectChatStartedEvent,
): CloudAgentWatcherFired {
  return { trigger: CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER, event };
}

function chatFired(
  trigger: CloudChatTurnWatcherTrigger,
  event: CloudAgentWatcherFiredEvent,
): CloudAgentWatcherFired {
  return {
    trigger,
    target: {
      workspaceId: event.projectId,
      worktreeId: event.worktreeId,
      chatId: event.chatId,
    },
    event,
  };
}

async function ownerHasWatchers(ownerUserId: number): Promise<boolean> {
  const owner = await prisma.user.findUnique({
    where: { id: ownerUserId },
    select: { id: true, externalId: true, email: true, name: true, role: true },
  });
  if (owner === null) return false;
  return isCloudAgentActionsEnabledForBrowserUser(owner);
}

async function deliver(
  claim: ClaimedCloudAgentWatcher,
  fired: CloudAgentWatcherFired,
  now: Date,
  options: { readonly resumed: boolean; readonly signal?: AbortSignal },
): Promise<CloudAgentWatcherDisposition> {
  const attempts = claim.attempts + 1;
  const settle = async (
    disposition: CloudAgentWatcherDisposition,
    data: Prisma.CloudAgentWatcherUpdateManyMutationInput,
  ): Promise<CloudAgentWatcherDisposition> =>
    (await releaseCloudAgentWatcher(claim, now, data))
      ? disposition
      : 'superseded';
  let delivered: Prisma.CloudAgentWatcherUpdateManyMutationInput;
  try {
    const receipt = await deliverCloudAgentWatcher({
      watcherId: claim.externalId,
      ownerUserId: claim.ownerUserId,
      destinationChatId: claim.destinationChatExternalId,
      label: claim.label ?? defaultDeliveryLabel(fired),
      followUpInstruction: claim.followUpInstruction,
      fired,
      attempts: claim.attempts,
      armGeneration: claim.armGeneration,
      deliveryCount: claim.deliveryCount,
      ...(options.resumed ? { resumed: true } : {}),
      ...bounded(options.signal),
    });
    logger.info('cloud agent watcher delivered', {
      watcherId: claim.externalId,
      outcome:
        fired.trigger === CLOUD_PIPELINE_WATCHER_TRIGGER
          ? fired.event.status
          : fired.trigger === CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER ||
              fired.trigger === CLOUD_SCHEDULED_WAKEUP_TRIGGER
            ? fired.event.kind
            : fired.event.outcome,
      replayed: receipt.replayed,
      queued: receipt.queued,
      attempts,
    });
    delivered =
      fired.trigger === CLOUD_PIPELINE_WATCHER_TRIGGER &&
      fired.event.status === 'paused'
        ? rearmedAfterPause(now)
        : { status: CloudAgentWatcherStatus.DELIVERED, attempts };
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
    if (
      error instanceof CloudWorktreeError &&
      error.code === 'cloud-worktree-combining'
    ) {
      return settle('retry', {
        nextCheckAt: new Date(now.getTime() + DELIVERY_BACKOFF_BASE_MS),
      });
    }
    const permanent =
      error instanceof CloudAgentWatcherDeliveryError && error.permanent;
    const exhausted = attempts >= CLOUD_AGENT_WATCHER_MAX_DELIVERY_ATTEMPTS;
    logger.warn('cloud agent watcher delivery failed', {
      watcherId: claim.externalId,
      attempts,
      permanent,
      error: error instanceof Error ? error.message : String(error),
    });
    if (permanent || exhausted) {
      return settle('failed', {
        status: CloudAgentWatcherStatus.DELIVERY_FAILED,
        attempts,
      });
    }
    return settle('retry', {
      attempts,
      nextCheckAt: new Date(
        now.getTime() + DELIVERY_BACKOFF_BASE_MS * 2 ** (attempts - 1),
      ),
    });
  }
  return settle('delivered', delivered);
}

function defaultDeliveryLabel(fired: CloudAgentWatcherFired): string {
  switch (fired.trigger) {
    case CLOUD_PIPELINE_WATCHER_TRIGGER:
      return 'Workflow run';
    case CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER:
      return 'New chat';
    case CLOUD_SCHEDULED_WAKEUP_TRIGGER:
      return 'Scheduled wakeup';
    default:
      return 'Chat completion';
  }
}

function rearmedAfterPause(
  now: Date,
): Prisma.CloudAgentWatcherUpdateManyMutationInput {
  return {
    status: CloudAgentWatcherStatus.ACTIVE,
    attempts: 0,
    firedAt: null,
    firedEvent: Prisma.DbNull,
    deliveryCount: { increment: 1 },
    nextCheckAt: new Date(now.getTime() + CLOUD_AGENT_WATCHER_RECHECK_MS),
  };
}

const LIVE_STATUSES: readonly CloudAgentWatcherStatus[] = [
  CloudAgentWatcherStatus.ACTIVE,
  CloudAgentWatcherStatus.FIRING,
];

export async function processClaimedCloudAgentWatcher(
  claim: ClaimedCloudAgentWatcher,
  now: Date,
  signal?: AbortSignal,
): Promise<CloudAgentWatcherDisposition> {
  if (!(await ownerHasWatchers(claim.ownerUserId))) {
    return (
      (await reschedule(claim, now, CLOUD_AGENT_WATCHER_PAUSED_MS)) ?? 'paused'
    );
  }
  const stored = storedFiredEvent(claim);
  if (stored !== null) {
    if (
      stored.trigger === CLOUD_SCHEDULED_WAKEUP_TRIGGER &&
      !(await wakeupChatIsLive(claim))
    )
      return dropWakeup(claim, now);
    return deliver(claim, stored, now, { resumed: true, ...bounded(signal) });
  }
  if (claim.trigger === CLOUD_PIPELINE_WATCHER_TRIGGER) {
    return processRunWatcher(claim, now, signal);
  }
  if (claim.trigger === CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER) {
    return processNewChatWatcher(claim, now, signal);
  }
  if (claim.trigger === CLOUD_SCHEDULED_WAKEUP_TRIGGER) {
    return processWakeup(claim, now, signal);
  }
  const chatTarget = claim.targetChatExternalId;
  const [identity] =
    chatTarget === null
      ? [null]
      : await storedWatcherTargets(claim.ownerUserId, [
          { ...claim, targetChatExternalId: chatTarget },
        ]);
  if (identity == null) {
    logger.warn('cloud agent watcher target cannot be named', {
      watcherId: claim.externalId,
    });
    return (await releaseCloudAgentWatcher(claim, now, {
      status: CloudAgentWatcherStatus.DELIVERY_FAILED,
    }))
      ? 'failed'
      : 'superseded';
  }
  const observed = await observeTarget(claim, identity, now, signal);
  if (observed.kind === 'unavailable') {
    return (
      (await reschedule(claim, now, CORE_ERROR_RECHECK_MS)) ?? 'rescheduled'
    );
  }
  if (observed.kind === 'wait') {
    return (
      (await reschedule(
        claim,
        now,
        CLOUD_AGENT_WATCHER_RECHECK_MS,
        observed.progress,
      )) ?? 'rescheduled'
    );
  }
  if (!(await markCloudAgentWatcherFiring(claim, observed.event, now))) {
    return 'superseded';
  }
  return deliver(
    claim,
    chatFired(chatTurnTrigger(claim), observed.event),
    now,
    {
      resumed: false,
      ...bounded(signal),
    },
  );
}

async function wakeupChatIsLive(
  claim: ClaimedCloudAgentWatcher,
): Promise<boolean> {
  const chat = await prisma.cloudChat.findFirst({
    where: {
      externalId: claim.destinationChatExternalId,
      workspace: { account: { userId: claim.ownerUserId } },
    },
    select: {
      archivedAt: true,
      purgedAt: true,
      lifecycleRevision: true,
      workspace: { select: { archivedAt: true, purgedAt: true } },
    },
  });
  return (
    chat !== null &&
    chat.archivedAt === null &&
    chat.purgedAt === null &&
    chat.workspace.archivedAt === null &&
    chat.workspace.purgedAt === null &&
    (claim.baselineStateVersion === null ||
      claim.baselineStateVersion === String(chat.lifecycleRevision))
  );
}

async function dropWakeup(
  claim: ClaimedCloudAgentWatcher,
  now: Date,
): Promise<CloudAgentWatcherDisposition> {
  logger.info('cloud agent wakeup dropped', { watcherId: claim.externalId });
  return (await releaseCloudAgentWatcher(claim, now, {
    status: CloudAgentWatcherStatus.DELIVERY_FAILED,
  }))
    ? 'failed'
    : 'superseded';
}

async function processWakeup(
  claim: ClaimedCloudAgentWatcher,
  now: Date,
  signal?: AbortSignal,
): Promise<CloudAgentWatcherDisposition> {
  const { wakeupDelaySeconds, wakeupDueAt } = claim;
  if (
    wakeupDelaySeconds === null ||
    wakeupDueAt === null ||
    !(await wakeupChatIsLive(claim))
  )
    return dropWakeup(claim, now);
  if (wakeupDueAt.getTime() > now.getTime()) {
    return (
      (await reschedule(claim, now, wakeupDueAt.getTime() - now.getTime())) ??
      'rescheduled'
    );
  }
  const event: CloudScheduledWakeupFiredEvent = {
    kind: 'wakeup',
    delaySeconds: wakeupDelaySeconds,
    scheduledFor: wakeupDueAt.toISOString(),
    receivedAt: now.toISOString(),
  };
  if (!(await markCloudAgentWatcherFiring(claim, event, now))) {
    return 'superseded';
  }
  return deliver(
    claim,
    { trigger: CLOUD_SCHEDULED_WAKEUP_TRIGGER, event },
    now,
    { resumed: false, ...bounded(signal) },
  );
}

export const CLOUD_AGENT_WATCHER_NEW_CHAT_CANDIDATES = 10;
export const CLOUD_AGENT_WATCHER_NEW_CHAT_LOOKBACK_MS = 60 * 60_000;

type NewChatObservation =
  | { kind: 'fire'; event: CloudProjectChatStartedEvent }
  | { kind: 'wait'; excluded: readonly string[] };

async function firstInputSince(
  chat: {
    readonly createdAt: Date;
    readonly coreAgentSessionId: string;
    readonly continuedFromCoreSessionId: string | null;
    readonly _count: { readonly coreSessionHistory: number };
    readonly workspace: {
      readonly account: { readonly coreContextAccountId: string };
    };
  },
  startedAfter: Date,
  signal: AbortSignal | undefined,
): Promise<'started' | 'before' | 'unknown'> {
  if (chat.createdAt.getTime() >= startedAfter.getTime()) return 'started';
  if (
    chat.continuedFromCoreSessionId !== null ||
    chat._count.coreSessionHistory > 0
  )
    return 'before';
  const messages = await getCoreFacade().listMessages(
    chat.workspace.account.coreContextAccountId,
    chat.coreAgentSessionId,
    {
      limit: CLOUD_AGENT_WATCHER_MESSAGE_WINDOW,
      direction: 'forward',
      ...bounded(signal),
    },
  );
  const first = messages.find((message) => message.role === 'USER');
  if (first === undefined) return 'unknown';
  return first.createdAtMs >= startedAfter.getTime() ? 'started' : 'before';
}

async function observeNewChat(
  claim: ClaimedCloudAgentWatcher,
  startedAfter: Date,
  now: Date,
  signal: AbortSignal | undefined,
): Promise<NewChatObservation> {
  const task = claim.targetWorktreeExternalId;
  const candidates = await prisma.cloudChat.findMany({
    where: {
      workspace: {
        externalId: claim.workspaceExternalId,
        account: { userId: claim.ownerUserId },
      },
      provisioningState: CloudProvisioningState.READY,
      archivedAt: null,
      purgedAt: null,
      externalId: {
        notIn: [
          claim.destinationChatExternalId,
          ...claim.excludedChatExternalIds,
        ],
      },
      AND: [
        {
          OR: [
            { lastTurnSentAt: { gte: startedAfter } },
            {
              createdAt: {
                gte: new Date(
                  startedAfter.getTime() -
                    CLOUD_AGENT_WATCHER_NEW_CHAT_LOOKBACK_MS,
                ),
              },
              lastTurnSentAt: { not: null },
            },
          ],
        },
        ...(task === null
          ? []
          : [
              {
                OR: [
                  { externalId: task, taskChatExternalId: null },
                  { taskChatExternalId: task },
                ],
              },
            ]),
      ],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: CLOUD_AGENT_WATCHER_NEW_CHAT_CANDIDATES,
    select: {
      externalId: true,
      taskChatExternalId: true,
      createdAt: true,
      coreAgentSessionId: true,
      continuedFromCoreSessionId: true,
      _count: { select: { coreSessionHistory: true } },
      workspace: {
        select: { account: { select: { coreContextAccountId: true } } },
      },
    },
  });
  const excluded: string[] = [];
  for (const chat of candidates) {
    let started: Awaited<ReturnType<typeof firstInputSince>>;
    try {
      started = await firstInputSince(chat, startedAfter, signal);
    } catch (error) {
      if (signal?.aborted === true) throw error;
      logger.warn('cloud agent watcher could not read a new chat', {
        watcherId: claim.externalId,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (started === 'before') {
      excluded.push(chat.externalId);
      continue;
    }
    if (started === 'unknown') continue;
    return {
      kind: 'fire',
      event: {
        scope: 'project',
        kind: 'started',
        projectId: claim.workspaceExternalId,
        taskId: chat.taskChatExternalId ?? chat.externalId,
        chatId: chat.externalId,
        watched: {
          projectId: claim.workspaceExternalId,
          ...(task === null ? {} : { taskId: task }),
        },
        receivedAt: now.toISOString(),
      },
    };
  }
  return { kind: 'wait', excluded };
}

async function processNewChatWatcher(
  claim: ClaimedCloudAgentWatcher,
  now: Date,
  signal: AbortSignal | undefined,
): Promise<CloudAgentWatcherDisposition> {
  if (claim.startedAfter === null) {
    logger.warn('cloud agent watcher scope has no arming time', {
      watcherId: claim.externalId,
    });
    return (await releaseCloudAgentWatcher(claim, now, {
      status: CloudAgentWatcherStatus.DELIVERY_FAILED,
    }))
      ? 'failed'
      : 'superseded';
  }
  const observed = await observeNewChat(claim, claim.startedAfter, now, signal);
  if (observed.kind === 'wait') {
    const released = await releaseCloudAgentWatcher(claim, now, {
      nextCheckAt: new Date(now.getTime() + CLOUD_AGENT_WATCHER_RECHECK_MS),
      ...(observed.excluded.length === 0
        ? {}
        : { excludedChatExternalIds: { push: [...observed.excluded] } }),
    });
    return released ? 'rescheduled' : 'superseded';
  }
  if (!(await markCloudAgentWatcherFiring(claim, observed.event, now))) {
    return 'superseded';
  }
  return deliver(claim, startFired(observed.event), now, {
    resumed: false,
    ...bounded(signal),
  });
}

function watchProgress(progress: RunWatchProgress): SearchProgress {
  return {
    ...(progress.tracked === undefined
      ? {}
      : { trackedRunIds: [...progress.tracked] }),
    ...(progress.reported === undefined
      ? {}
      : { reportedPauseKeys: [...progress.reported] }),
  };
}

async function processRunWatcher(
  claim: ClaimedCloudAgentWatcher,
  now: Date,
  signal: AbortSignal | undefined,
): Promise<CloudAgentWatcherDisposition> {
  const observed = await observeCloudRun(claim, now);
  signal?.throwIfAborted();
  if (observed.kind === 'unavailable') {
    return (
      (await reschedule(claim, now, CORE_ERROR_RECHECK_MS)) ?? 'rescheduled'
    );
  }
  if (observed.kind === 'wait') {
    return (
      (await reschedule(
        claim,
        now,
        CLOUD_AGENT_WATCHER_RECHECK_MS,
        watchProgress(observed),
      )) ?? 'rescheduled'
    );
  }
  if (observed.kind === 'unwatched') {
    return (await releaseCloudAgentWatcher(claim, now, {
      status: CloudAgentWatcherStatus.EXPIRED,
    }))
      ? 'rescheduled'
      : 'superseded';
  }
  if (
    !(await markCloudAgentWatcherFiring(
      claim,
      observed.event,
      now,
      watchProgress(observed),
    ))
  ) {
    return 'superseded';
  }
  return deliver(
    claim,
    { trigger: CLOUD_PIPELINE_WATCHER_TRIGGER, event: observed.event },
    now,
    { resumed: false, ...bounded(signal) },
  );
}

function pollSignal(options: CloudAgentWatcherPollOptions): {
  readonly signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const request = options.signal;
  const followRequest = (): void => {
    controller.abort(request?.reason);
  };
  if (request?.aborted === true) followRequest();
  else request?.addEventListener('abort', followRequest, { once: true });
  const remaining =
    (options.deadlineMs ?? Date.now() + CLOUD_AGENT_WATCHER_POLL_BUDGET_MS) -
    Date.now();
  const outOfBudget = (): void => {
    controller.abort(
      new Error('The cloud agent watcher poll ran out of time.'),
    );
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (remaining <= 0) outOfBudget();
  else timer = setTimeout(outOfBudget, remaining);
  return {
    signal: controller.signal,
    dispose: (): void => {
      clearTimeout(timer);
      request?.removeEventListener('abort', followRequest);
    },
  };
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      reject(signal.reason);
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

async function handBack(
  claim: ClaimedCloudAgentWatcher,
  now: Date,
): Promise<CloudAgentWatcherDisposition> {
  logger.info('cloud agent watcher handed back at the poll deadline', {
    watcherId: claim.externalId,
  });
  return (await releaseCloudAgentWatcher(claim, now, {}))
    ? 'released'
    : 'superseded';
}

export async function runCloudAgentWatcherPoll(
  options: CloudAgentWatcherPollOptions = {},
): Promise<CloudAgentWatcherPollResult> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? 25;
  const leaseOwner = options.leaseOwner ?? randomUUID();
  const poll = pollSignal(options);
  try {
    const result: Record<
      (typeof CLOUD_AGENT_WATCHER_POLL_COUNTS)[number],
      number
    > = {
      expired: await expireCloudAgentWatchers(now),
      claimed: 0,
      delivered: 0,
      retry: 0,
      failed: 0,
      rescheduled: 0,
      paused: 0,
      superseded: 0,
      released: 0,
    };
    const claims = await claimCloudAgentWatchers(now, limit, leaseOwner);
    result.claimed = claims.length;
    for (const claim of claims) {
      if (poll.signal.aborted) {
        result[await handBack(claim, now)] += 1;
        continue;
      }
      try {
        result[
          await untilAborted(
            processClaimedCloudAgentWatcher(claim, now, poll.signal),
            poll.signal,
          )
        ] += 1;
      } catch (error) {
        if (poll.signal.aborted) {
          result[await handBack(claim, now)] += 1;
          continue;
        }
        logger.error('cloud agent watcher poll failed', {
          watcherId: claim.externalId,
          error: error instanceof Error ? error.message : String(error),
        });
        result[
          (await reschedule(claim, now, CORE_ERROR_RECHECK_MS)) ?? 'rescheduled'
        ] += 1;
      }
    }
    return result;
  } finally {
    poll.dispose();
  }
}
