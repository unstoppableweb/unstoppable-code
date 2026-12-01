import {
  AgentPortError,
  type AgentArmedChatWatcher,
  type AgentArmedScheduledWakeup,
  type AgentChatWatcherTarget,
  type AgentPipelineTerminalStatus,
  type AgentPipelineWatcherTarget,
  type AgentProjectChatScope,
  type AgentWatcherDeleteStatus,
  type AgentWatcherRecord,
} from '@canopy/agent-actions';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import type {
  ConversationHistoryPage,
  ConversationSnapshot,
  ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import type {
  CloudCoreMessage,
  CloudCoreSessionDetail,
} from '@/lib/cloud/core-wire';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { readCloudWorktreeMove } from '@/lib/cloud/cloud-worktree-move-receipt';
import { CloudAgentWatcherStatus, Prisma } from '../../../../generated/client';
import { agentActionUuid, webAgentTurnRequestId } from '../host-context';

export const CLOUD_CHAT_WATCHER_TRIGGER = 'worktree_chat_completion';
/**
 * A chat watcher armed by canonical project ids (CAN-6310). Its row is a
 * chat watcher's, on a chat of any project with the destination chat's
 * owner, and the poller observes it the same way.
 */
export const CLOUD_PROJECT_CHAT_WATCHER_TRIGGER =
  'project_task_chat_completion';
/** A watcher on a chat starting in a project or task (CAN-6310). */
export const CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER =
  'project_new_chat_started';
/** A watcher on a cloud run the destination chat started (CAN-6339). */
export const CLOUD_PIPELINE_WATCHER_TRIGGER = 'worktree_pipeline_completion';
/** A wakeup of the destination chat once its delay has passed (CAN-6311). */
export const CLOUD_SCHEDULED_WAKEUP_TRIGGER = 'scheduled_wakeup';

/** The triggers whose watchers wait for one chat's turn to end. */
export type CloudChatTurnWatcherTrigger =
  | typeof CLOUD_CHAT_WATCHER_TRIGGER
  | typeof CLOUD_PROJECT_CHAT_WATCHER_TRIGGER;

export function isCloudChatTurnWatcherTrigger(
  trigger: string,
): trigger is CloudChatTurnWatcherTrigger {
  return (
    trigger === CLOUD_CHAT_WATCHER_TRIGGER ||
    trigger === CLOUD_PROJECT_CHAT_WATCHER_TRIGGER
  );
}
/** A watcher that has not fired within a day is dropped. */
export const CLOUD_AGENT_WATCHER_TTL_MS = 24 * 60 * 60 * 1000;
/** Active watchers one destination chat may hold. */
export const CLOUD_AGENT_WATCHER_DESTINATION_CAP = 20;
/** The poller's first look at a new watcher. */
export const CLOUD_AGENT_WATCHER_FIRST_CHECK_DELAY_MS = 15_000;

const WATCHER_LOCK = 3060;

/** Statuses a chat still counts as watching under. */
export const LIVE_WATCHER_STATUSES: readonly CloudAgentWatcherStatus[] = [
  CloudAgentWatcherStatus.ACTIVE,
  CloudAgentWatcherStatus.FIRING,
];

const TERMINAL_TURN_STATUSES: ReadonlySet<ConversationTurn['status']> = new Set(
  ['COMPLETED', 'FAILED', 'INTERRUPTED', 'CANCELLED'],
);

const LIVE_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'QUEUED',
  'STARTING',
  'RUNNING',
  'CONTINUE_REQUESTED',
  'CANCELLING',
]);

/** Whether a Core session is running or about to: a turn is in flight. */
export function isLiveCoreSession(session: CloudCoreSessionDetail): boolean {
  return (
    session.activeTurnId !== undefined ||
    LIVE_SESSION_STATUSES.has(session.status.toUpperCase())
  );
}

/** Session statuses Core holds while it starts a turn that names no turn yet. */
const STARTING_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'QUEUED',
  'STARTING',
  'CONTINUE_REQUESTED',
]);

/**
 * Whether Core runs a turn of the session, or is starting one, on turn
 * evidence: the turn Core names as active, or a session starting a queued
 * turn. Core keeps a session RUNNING for minutes after its last turn ends
 * (CAN-6607), so RUNNING or CANCELLING with no active turn is not a turn
 * (CAN-6623).
 */
export function isCoreTurnRunning(session: CloudCoreSessionDetail): boolean {
  return (
    session.activeTurnId !== undefined ||
    STARTING_SESSION_STATUSES.has(session.status.toUpperCase())
  );
}

/** Core's durable sequence of the newest message, or 0 without one. */
export function latestMessageSequence(
  messages: readonly CloudCoreMessage[],
): bigint {
  let latest = BigInt(0);
  for (const message of messages) {
    const sequence = BigInt(message.sequence ?? 0);
    if (sequence > latest) latest = sequence;
  }
  return latest;
}

export function isTerminalTurn(turn: ConversationTurn): boolean {
  return TERMINAL_TURN_STATUSES.has(turn.status);
}

/** The turn Core queued last; turns are ordered by their queue position. */
export function latestTurn(
  turns: readonly ConversationTurn[],
): ConversationTurn | null {
  let latest: ConversationTurn | null = null;
  for (const turn of turns) {
    if (latest === null || BigInt(turn.queueOrder) > BigInt(latest.queueOrder))
      latest = turn;
  }
  return latest;
}

export function isConversationSnapshot(
  value: ConversationSnapshot | ConversationHistoryPage,
): value is ConversationSnapshot {
  return !('@type' in value);
}

/**
 * What the watcher remembers about the target at setup. On a conversation
 * v2 session, `stateVersion` is the conversation's state version, `turnId`
 * the latest turn if it had already finished, `queueOrder` the highest
 * queue position, and `unfinishedTurnIds` the turns still queued or running;
 * the watcher fires only for a turn that was unfinished at setup or queued
 * after it. On a v1 session, `stateVersion` is the newest message
 * sequence, `turnId` the turn running at setup, and `sessionStatus` the
 * session's status; the watcher fires once the session is idle again with
 * a newer message, or once a session that was still open at setup ends.
 */
export interface WatcherTargetBaseline {
  readonly stateVersion: bigint;
  readonly turnId: string | null;
  /** The v1 session's status at setup; null on a v2 session. */
  readonly sessionStatus: string | null;
  /** The v2 highest queue position at setup (-1 with no turns); null on v1. */
  readonly queueOrder: bigint | null;
  /** The v2 turns still queued or running at setup; empty on v1. */
  readonly unfinishedTurnIds: readonly string[];
}

export function baselineOfSnapshot(
  snapshot: ConversationSnapshot,
): WatcherTargetBaseline {
  const latest = latestTurn(snapshot.turns);
  return {
    stateVersion: BigInt(snapshot.stateVersion),
    turnId: latest !== null && isTerminalTurn(latest) ? latest.turnId : null,
    sessionStatus: null,
    queueOrder: latest === null ? BigInt(-1) : BigInt(latest.queueOrder),
    unfinishedTurnIds: snapshot.turns
      .filter((turn) => !isTerminalTurn(turn))
      .map((turn) => turn.turnId),
  };
}

export function baselineOfSession(
  session: CloudCoreSessionDetail,
  messages: readonly CloudCoreMessage[],
): WatcherTargetBaseline {
  return {
    stateVersion: latestMessageSequence(messages),
    turnId: session.activeTurnId ?? null,
    sessionStatus: session.status,
    queueOrder: null,
    unfinishedTurnIds: [],
  };
}

/** The target chat as the watcher reads it through Core. */
export interface WatcherTargetSession {
  readonly accountId: string;
  readonly sessionId: string;
  readonly protocolVersion: number | null;
}

/** Messages read per look at a v1 target; a turn's reply is near the end. */
export const CLOUD_AGENT_WATCHER_MESSAGE_WINDOW = 20;

export interface ArmCloudChatWatcherInput {
  readonly ownerUserId: number;
  readonly destinationChatId: string;
  readonly target: AgentChatWatcherTarget;
  /**
   * How the watcher was armed, which its list rows and fired events name;
   * `worktree_chat_completion` by default.
   */
  readonly trigger?: CloudChatTurnWatcherTrigger;
  readonly label?: string;
  readonly followUpInstruction?: string;
  readonly allowDuplicate?: boolean;
  readonly armForNextCompletion: boolean;
  /**
   * The write whose submitted turn the watcher waits for. A bound watcher
   * fires only when that turn ends, and is never deduped either way.
   */
  readonly forWrite?: { readonly idempotencyKey: string };
  readonly idempotencyKey: string;
  readonly now?: Date;
}

export function cloudAgentWatcherId(
  ownerUserId: number,
  idempotencyKey: string,
): string {
  return agentActionUuid(`watcher:${String(ownerUserId)}:${idempotencyKey}`);
}

/** The label column's width, in characters (code points). */
const LABEL_COLUMN_WIDTH = 256;

/**
 * `text` cut to at most `max` code points without splitting a grapheme,
 * ending in an ellipsis when it was cut.
 */
function boundText(text: string, max: number): string {
  if (Array.from(text).length <= max) return text;
  let kept = '';
  let width = 0;
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  for (const { segment } of segmenter.segment(text)) {
    const next = Array.from(segment).length;
    if (width + next > max - 1) break;
    kept += segment;
    width += next;
  }
  return `${kept}\u2026`;
}

/** The label a watcher armed without one shows, within the label column. */
export function defaultWatcherLabel(targetTitle: string | null): string {
  const title = targetTitle?.trim();
  return boundText(
    `Chat completion: ${title && title.length > 0 ? title : 'untitled chat'}`,
    LABEL_COLUMN_WIDTH,
  );
}

interface TargetReading {
  readonly baseline: WatcherTargetBaseline;
  readonly live: boolean;
}

async function readTargetBaseline(
  target: WatcherTargetSession,
): Promise<TargetReading> {
  const core = getCoreFacade();
  if (target.protocolVersion !== 2) {
    const [session, messages] = await Promise.all([
      core.getAgentSession(target.accountId, target.sessionId),
      core.listMessages(target.accountId, target.sessionId, {
        limit: CLOUD_AGENT_WATCHER_MESSAGE_WINDOW,
        direction: 'backward',
      }),
    ]);
    return {
      baseline: baselineOfSession(session, messages),
      live: isLiveCoreSession(session),
    };
  }
  const conversation = await core.getAgentConversation(
    target.accountId,
    target.sessionId,
  );
  if (!isConversationSnapshot(conversation)) {
    throw new AgentPortError(
      'execution_failed',
      'The target chat could not be read.',
      true,
    );
  }
  const baseline = baselineOfSnapshot(conversation);
  return { baseline, live: baseline.unfinishedTurnIds.length > 0 };
}

type WatcherClient = Pick<typeof prisma, 'cloudAgentWatcher'>;

/**
 * What a key already armed for its owner: its own watcher, in any status
 * but deleted (`own`), or the watcher it was deduped onto (`deduped`).
 * `ownRow` says whether the key's own row exists at all, deleted or not,
 * so arming it again updates that row instead of inserting one.
 */
async function armedForKey(
  client: WatcherClient,
  ownerUserId: number,
  keyId: string,
): Promise<{
  readonly armed: AgentArmedChatWatcher | null;
  readonly ownRow: boolean;
}> {
  const own = await client.cloudAgentWatcher.findUnique({
    where: { externalId: keyId },
    select: { externalId: true, status: true },
  });
  if (own !== null && own.status !== CloudAgentWatcherStatus.DELETED) {
    return {
      armed: { watcherId: own.externalId, created: true },
      ownRow: true,
    };
  }
  const deduped = await client.cloudAgentWatcher.findFirst({
    where: {
      ownerUserId,
      dedupedKeyIds: { has: keyId },
      status: { not: CloudAgentWatcherStatus.DELETED },
    },
    select: { externalId: true },
  });
  return {
    armed:
      deduped === null
        ? null
        : { watcherId: deduped.externalId, created: false },
    ownRow: own !== null,
  };
}

/** What arming reads of its target chat. */
const TARGET_CHAT_SELECT = {
  externalId: true,
  taskChatExternalId: true,
  title: true,
  coreAgentSessionId: true,
  protocolVersion: true,
  workspace: {
    select: {
      externalId: true,
      account: { select: { coreContextAccountId: true } },
    },
  },
} as const;

/**
 * Arm a chat-completion watcher owned by the destination chat's owner.
 *
 * - Arming again under a key that already armed a watcher returns that
 *   watcher and arms nothing, also after it fired, failed delivery, or
 *   expired, so a retried write reuses the watchers it armed. The key's own
 *   watcher id derives from the idempotency key (`created: true`).
 * - Unless `allowDuplicate` is set, an identical active watcher of the
 *   destination chat (same target, label, and follow-up) is returned with
 *   `created: false` instead of arming another, and the key is recorded on
 *   it, so arming the key again returns it the same way.
 * - A deleted watcher no longer counts: arming its key again arms its own
 *   watcher anew.
 *
 * The target's conversation is read first so the watcher fires only for a
 * turn that finishes later. An unbound watcher armed without
 * `armForNextCompletion` needs a turn queued or running in that same read.
 */
export async function armCloudChatWatcher(
  input: ArmCloudChatWatcherInput,
): Promise<AgentArmedChatWatcher> {
  const now = input.now ?? new Date();
  const existing = await armedForKey(
    prisma,
    input.ownerUserId,
    cloudAgentWatcherId(input.ownerUserId, input.idempotencyKey),
  );
  if (existing.armed !== null) return existing.armed;

  const resolved = await resolveCloudWatcherTarget(
    input.ownerUserId,
    input.target,
  );
  const target = await prisma.cloudChat.findFirst({
    where: {
      externalId: resolved.chatId,
      purgedAt: null,
      workspace: {
        externalId: resolved.workspaceId,
        account: { userId: input.ownerUserId },
      },
    },
    select: TARGET_CHAT_SELECT,
  });
  if (target === null) {
    throw new AgentPortError(
      'not_found',
      `Chat ${input.target.chatId} was not found.`,
    );
  }
  const { baseline, live } = await readTargetBaseline({
    accountId: target.workspace.account.coreContextAccountId,
    sessionId: target.coreAgentSessionId,
    protocolVersion: target.protocolVersion,
  });
  if (!live && !input.armForNextCompletion && input.forWrite === undefined) {
    throw new AgentPortError(
      'invalid_target',
      `Chat ${input.target.chatId} is idle. Set armForNextCompletion: true to watch its next turn.`,
    );
  }
  return persistArmedCloudChatWatcher(
    { ...input, target: watcherTargetOfChat(target) },
    {
      label: input.label ?? defaultWatcherLabel(target.title),
      followUpInstruction: input.followUpInstruction ?? null,
      baseline,
      now,
    },
  );
}

export interface ArmCloudProjectNewChatWatcherInput {
  readonly ownerUserId: number;
  readonly destinationChatId: string;
  /** The project, and the task when one was named, resolved by the caller. */
  readonly target: AgentProjectChatScope;
  /** The project's name and the task's title, for the default label. */
  readonly scopeTitle: string | null;
  readonly label?: string;
  readonly followUpInstruction?: string;
  readonly allowDuplicate?: boolean;
  readonly idempotencyKey: string;
  readonly now?: Date;
}

/** The label a new-chat watcher armed without one shows. */
export function defaultNewChatWatcherLabel(scopeTitle: string | null): string {
  const title = scopeTitle?.trim();
  return boundText(
    `New chat: ${title && title.length > 0 ? title : 'untitled project'}`,
    LABEL_COLUMN_WIDTH,
  );
}

/**
 * Arm a `project_new_chat_started` watcher on a project, or one of its
 * tasks, the caller has already resolved under its target rules. It fires
 * once, for the first chat in that scope, other than the destination chat,
 * whose first input comes at or after this arming (`startedAfter`). Keys,
 * dedupe (same scope, label and follow-up), the destination's cap and
 * re-arming a deleted key's watcher work as for a chat watcher.
 */
export async function armCloudProjectNewChatWatcher(
  input: ArmCloudProjectNewChatWatcherInput,
): Promise<AgentArmedChatWatcher> {
  const now = input.now ?? new Date();
  const externalId = cloudAgentWatcherId(
    input.ownerUserId,
    input.idempotencyKey,
  );
  const label = input.label ?? defaultNewChatWatcherLabel(input.scopeTitle);
  const followUpInstruction = input.followUpInstruction ?? null;
  const taskId = input.target.taskId ?? null;
  return prisma.$transaction(async (tx): Promise<AgentArmedChatWatcher> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WATCHER_LOCK}, ${input.ownerUserId})`;
    const existing = await armedForKey(tx, input.ownerUserId, externalId);
    if (existing.armed !== null) return existing.armed;
    if (input.allowDuplicate !== true) {
      const duplicate = await tx.cloudAgentWatcher.findFirst({
        where: {
          destinationChatExternalId: input.destinationChatId,
          trigger: CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER,
          workspaceExternalId: input.target.projectId,
          targetWorktreeExternalId: taskId,
          label,
          followUpInstruction,
          status: CloudAgentWatcherStatus.ACTIVE,
        },
        select: { externalId: true },
      });
      if (duplicate !== null) {
        await tx.cloudAgentWatcher.updateMany({
          where: { externalId: duplicate.externalId },
          data: { dedupedKeyIds: { push: externalId } },
        });
        return { watcherId: duplicate.externalId, created: false };
      }
    }
    await requireDestinationCapacity(tx, input.destinationChatId);
    const row = {
      ...unusedTargetColumns(),
      destinationChatExternalId: input.destinationChatId,
      workspaceExternalId: input.target.projectId,
      trigger: CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER,
      targetWorktreeExternalId: taskId,
      startedAfter: now,
      label,
      followUpInstruction,
      ...freshArmColumns(now),
    };
    if (existing.ownRow) {
      await tx.cloudAgentWatcher.updateMany({
        where: { externalId, status: CloudAgentWatcherStatus.DELETED },
        data: { ...row, armGeneration: { increment: 1 } },
      });
    } else {
      await tx.cloudAgentWatcher.create({
        data: {
          externalId,
          ownerUserId: input.ownerUserId,
          ...row,
          createdAt: now,
        },
        select: { externalId: true },
      });
    }
    return { watcherId: externalId, created: true };
  });
}

/**
 * The target and baseline columns a watcher of another trigger leaves
 * empty, so a key re-armed under a new trigger keeps nothing of the old.
 */
function unusedTargetColumns(): {
  readonly targetChatExternalId: null;
  readonly targetOperationId: null;
  readonly targetPipelineId: null;
  readonly armedAt: null;
  readonly targetTerminalStatuses: string[];
  readonly trackedRunIds: string[];
  readonly reportedPauseKeys: string[];
  readonly baselineStateVersion: null;
  readonly baselineTurnId: null;
  readonly baselineSessionStatus: null;
  readonly baselineQueueOrder: null;
  readonly baselineUnfinishedTurnIds: string[];
  readonly boundClientRequestId: null;
  readonly boundMessageSequence: null;
  readonly boundScanPosition: null;
  readonly boundHistoryCursor: null;
  readonly boundReplySequence: null;
  readonly startedAfter: null;
  readonly excludedChatExternalIds: string[];
  readonly wakeupDelaySeconds: null;
  readonly wakeupDueAt: null;
} {
  return {
    targetChatExternalId: null,
    targetOperationId: null,
    targetPipelineId: null,
    armedAt: null,
    targetTerminalStatuses: [],
    trackedRunIds: [],
    reportedPauseKeys: [],
    baselineStateVersion: null,
    baselineTurnId: null,
    baselineSessionStatus: null,
    baselineQueueOrder: null,
    baselineUnfinishedTurnIds: [],
    boundClientRequestId: null,
    boundMessageSequence: null,
    boundScanPosition: null,
    boundHistoryCursor: null,
    boundReplySequence: null,
    startedAfter: null,
    excludedChatExternalIds: [],
    wakeupDelaySeconds: null,
    wakeupDueAt: null,
  };
}

/** The lifecycle columns every newly armed watcher starts with. */
function freshArmColumns(now: Date): {
  readonly status: CloudAgentWatcherStatus;
  readonly leaseOwner: null;
  readonly leaseExpiresAt: null;
  readonly attempts: number;
  readonly firedAt: null;
  readonly firedEvent: typeof Prisma.DbNull;
  readonly dedupedKeyIds: string[];
  readonly nextCheckAt: Date;
  readonly expiresAt: Date;
  readonly updatedAt: Date;
} {
  return {
    status: CloudAgentWatcherStatus.ACTIVE,
    leaseOwner: null,
    leaseExpiresAt: null,
    attempts: 0,
    firedAt: null,
    firedEvent: Prisma.DbNull,
    dedupedKeyIds: [],
    nextCheckAt: new Date(
      now.getTime() + CLOUD_AGENT_WATCHER_FIRST_CHECK_DELAY_MS,
    ),
    expiresAt: new Date(now.getTime() + CLOUD_AGENT_WATCHER_TTL_MS),
    updatedAt: now,
  };
}

/** Refuse a watcher the destination chat has no room for. */
async function requireDestinationCapacity(
  client: WatcherClient,
  destinationChatId: string,
): Promise<void> {
  const active = await client.cloudAgentWatcher.count({
    where: {
      destinationChatExternalId: destinationChatId,
      status: { in: [...LIVE_WATCHER_STATUSES] },
    },
  });
  if (active >= CLOUD_AGENT_WATCHER_DESTINATION_CAP) {
    throw new AgentPortError(
      'quota_exceeded',
      `This chat already has ${String(CLOUD_AGENT_WATCHER_DESTINATION_CAP)} active watchers. Delete one before adding another.`,
    );
  }
}

/**
 * `target` where its chat is now. An Add repository combine moves a chat's
 * worktree to another project, so a target naming the project it left (a
 * replayed event's, which is never rewritten) names the chat's current one
 * when the chat (its task and id as `watcherTargetOfChat` gives them) is the
 * owner's and a committed move receipt from that project answers its live
 * owner. Any other target is returned as given.
 */
export async function resolveCloudWatcherTarget(
  ownerUserId: number,
  target: AgentChatWatcherTarget,
): Promise<AgentChatWatcherTarget> {
  if (!isUuid(target.chatId) || !isUuid(target.workspaceId)) return target;
  const chat = await prisma.cloudChat.findFirst({
    where: {
      externalId: target.chatId.toLowerCase(),
      purgedAt: null,
      workspace: { account: { userId: ownerUserId } },
    },
    select: {
      externalId: true,
      taskChatExternalId: true,
      workspace: { select: { externalId: true } },
      cloudWorktree: { select: { externalId: true } },
    },
  });
  if (
    chat === null ||
    chat.cloudWorktree === null ||
    chat.workspace.externalId === target.workspaceId.toLowerCase() ||
    watcherTargetOfChat(chat).worktreeId !== target.worktreeId.toLowerCase()
  )
    return target;
  const moved = await readCloudWorktreeMove(
    ownerUserId,
    chat.cloudWorktree.externalId,
    target.workspaceId,
  );
  return moved === null ? target : { ...target, workspaceId: moved.projectId };
}

/** A chat's identity as a watcher target: its workspace, task, and id. */
function watcherTargetOfChat(chat: {
  readonly externalId: string;
  readonly taskChatExternalId: string | null;
  readonly workspace: { readonly externalId: string };
}): AgentChatWatcherTarget {
  return {
    workspaceId: chat.workspace.externalId,
    worktreeId: chat.taskChatExternalId ?? chat.externalId,
    chatId: chat.externalId,
  };
}

/** What a watcher row stores of its target. */
export interface StoredWatcherTarget {
  readonly workspaceExternalId: string;
  readonly targetChatExternalId: string;
  readonly targetWorktreeExternalId: string | null;
}

/**
 * The targets of an owner's watcher rows, as they were armed: the stored
 * workspace, task, and chat. A row armed before its task was stored reads
 * the task from its chat, archived or purged alike, in the same workspace;
 * null when that chat is gone too, since no task can be named for it.
 */
export async function storedWatcherTargets(
  ownerUserId: number,
  rows: readonly StoredWatcherTarget[],
): Promise<(AgentChatWatcherTarget | null)[]> {
  const missing = [
    ...new Set(
      rows
        .filter((row) => row.targetWorktreeExternalId === null)
        .map((row) => row.targetChatExternalId),
    ),
  ];
  const chats =
    missing.length === 0
      ? []
      : await prisma.cloudChat.findMany({
          where: {
            externalId: { in: missing },
            workspace: { account: { userId: ownerUserId } },
          },
          select: {
            externalId: true,
            taskChatExternalId: true,
            workspace: { select: { externalId: true } },
          },
        });
  const found = new Map(
    chats.map((chat) => [chat.externalId, watcherTargetOfChat(chat)]),
  );
  return rows.map((row): AgentChatWatcherTarget | null => {
    if (row.targetWorktreeExternalId !== null) {
      return {
        workspaceId: row.workspaceExternalId,
        worktreeId: row.targetWorktreeExternalId,
        chatId: row.targetChatExternalId,
      };
    }
    const chat = found.get(row.targetChatExternalId);
    return chat === undefined || chat.workspaceId !== row.workspaceExternalId
      ? null
      : chat;
  });
}

/**
 * The armed watcher's row, written under the owner's lock once the target's
 * baseline is known. `target` is the identity resolved from the target's
 * chat row, which every event the watcher fires names. The row is the
 * watcher the key already armed (its own, unless deleted, or the one it was
 * deduped onto), an identical active one (without `allowDuplicate`, which
 * records the key on it), the key's deleted
 * watcher armed again under its id with the next arm generation, no stored
 * event, and no deduped keys, or a new row.
 */
export async function persistArmedCloudChatWatcher(
  input: Pick<
    ArmCloudChatWatcherInput,
    | 'ownerUserId'
    | 'destinationChatId'
    | 'target'
    | 'trigger'
    | 'allowDuplicate'
    | 'forWrite'
    | 'idempotencyKey'
  >,
  armed: {
    readonly label: string;
    readonly followUpInstruction: string | null;
    readonly baseline: WatcherTargetBaseline;
    readonly now: Date;
  },
): Promise<AgentArmedChatWatcher> {
  const { label, followUpInstruction, baseline, now } = armed;
  const trigger = input.trigger ?? CLOUD_CHAT_WATCHER_TRIGGER;
  const externalId = cloudAgentWatcherId(
    input.ownerUserId,
    input.idempotencyKey,
  );
  return prisma.$transaction(async (tx): Promise<AgentArmedChatWatcher> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WATCHER_LOCK}, ${input.ownerUserId})`;
    const existing = await armedForKey(tx, input.ownerUserId, externalId);
    if (existing.armed !== null) return existing.armed;
    const boundClientRequestId =
      input.forWrite === undefined
        ? null
        : webAgentTurnRequestId(
            input.ownerUserId,
            input.forWrite.idempotencyKey,
          );
    if (input.allowDuplicate !== true && boundClientRequestId === null) {
      const duplicate = await tx.cloudAgentWatcher.findFirst({
        where: {
          // A write-bound watcher belongs to its write alone.
          boundClientRequestId: null,
          destinationChatExternalId: input.destinationChatId,
          targetChatExternalId: input.target.chatId,
          trigger,
          label,
          followUpInstruction,
          status: CloudAgentWatcherStatus.ACTIVE,
        },
        select: { externalId: true },
      });
      if (duplicate !== null) {
        await tx.cloudAgentWatcher.updateMany({
          where: { externalId: duplicate.externalId },
          data: { dedupedKeyIds: { push: externalId } },
        });
        return { watcherId: duplicate.externalId, created: false };
      }
    }
    await requireDestinationCapacity(tx, input.destinationChatId);
    const row = {
      ...unusedTargetColumns(),
      destinationChatExternalId: input.destinationChatId,
      workspaceExternalId: input.target.workspaceId,
      trigger,
      targetChatExternalId: input.target.chatId,
      targetWorktreeExternalId: input.target.worktreeId,
      baselineStateVersion: baseline.stateVersion,
      baselineTurnId: baseline.turnId,
      baselineSessionStatus: baseline.sessionStatus,
      baselineQueueOrder: baseline.queueOrder,
      baselineUnfinishedTurnIds: [...baseline.unfinishedTurnIds],
      boundClientRequestId,
      label,
      followUpInstruction,
      ...freshArmColumns(now),
    };
    if (existing.ownRow) {
      // The key's watcher was deleted; the key arms it again under its id,
      // as a new generation, so its delivery posts a new turn.
      await tx.cloudAgentWatcher.updateMany({
        where: { externalId, status: CloudAgentWatcherStatus.DELETED },
        data: { ...row, armGeneration: { increment: 1 } },
      });
    } else {
      await tx.cloudAgentWatcher.create({
        data: {
          externalId,
          ownerUserId: input.ownerUserId,
          ...row,
          createdAt: now,
        },
        select: { externalId: true },
      });
    }
    return { watcherId: externalId, created: true };
  });
}

export interface ArmCloudPipelineWatcherInput {
  readonly ownerUserId: number;
  readonly destinationChatId: string;
  /** The destination chat's project and task, which started the run. */
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly target: AgentPipelineWatcherTarget;
  /**
   * The watched run's workflow name, for the default label; null on a
   * watcher on later runs, which names their workflow id instead.
   */
  readonly pipelineName: string | null;
  readonly label?: string;
  readonly followUpInstruction?: string;
  readonly allowDuplicate?: boolean;
  readonly idempotencyKey: string;
  readonly now?: Date;
}

/** The label a run watcher armed without one shows, within the label column. */
export function defaultRunWatcherLabel(pipelineName: string): string {
  const name = pipelineName.trim();
  return boundText(
    `Workflow run: ${name.length > 0 ? name : 'untitled workflow'}`,
    LABEL_COLUMN_WIDTH,
  );
}

/** The default label of a watcher on the runs its chat starts later. */
export function defaultLaterRunsWatcherLabel(
  pipelineId: string | null,
): string {
  return boundText(
    pipelineId === null ? 'Workflow runs' : `Workflow runs: ${pipelineId}`,
    LABEL_COLUMN_WIDTH,
  );
}

/**
 * A run's reported pause as `reported_pause_keys` holds it: one entry per
 * run, its latest reported pause (`cloudRunPauseKey`).
 */
export function reportedPauseEntry(
  executionId: string,
  pauseKey: string,
): string {
  return `${executionId.toLowerCase()}:${pauseKey}`;
}

/** The terminal statuses a watcher fires on, in a stable order. */
function storedTerminalStatuses(
  statuses: readonly AgentPipelineTerminalStatus[] | undefined,
): AgentPipelineTerminalStatus[] {
  const order: readonly AgentPipelineTerminalStatus[] = [
    'success',
    'failure',
    'cancelled',
  ];
  return order.filter((status) => statuses?.includes(status) ?? false);
}

/**
 * The watcher a key already armed for its owner (its own, unless deleted, or
 * the one it was deduped onto), or null. A retried setup gets it back before
 * the run is read again, so a run that ended since still answers the
 * watcher the first attempt armed.
 */
export async function cloudWatcherArmedForKey(
  ownerUserId: number,
  idempotencyKey: string,
): Promise<AgentArmedChatWatcher | null> {
  return (
    await armedForKey(
      prisma,
      ownerUserId,
      cloudAgentWatcherId(ownerUserId, idempotencyKey),
    )
  ).armed;
}

/**
 * Arm a watcher on a cloud run the destination chat started, once the
 * caller has read the run and found it live, or, without an execution id,
 * on the runs it starts from now on, of one workflow when `pipelineId`
 * names it (CAN-6391). It records when it was armed (`armed_at`), so only
 * a pause that begins after notifies. Keys, dedupe, the
 * destination's cap and re-arming a deleted key's watcher work as for a
 * chat watcher (`persistArmedCloudChatWatcher`); a duplicate is an active
 * watcher on the same run (or later runs of the same workflow) with the
 * same statuses, label and follow-up.
 */
export async function armCloudPipelineWatcher(
  input: ArmCloudPipelineWatcherInput,
): Promise<AgentArmedChatWatcher> {
  const now = input.now ?? new Date();
  const externalId = cloudAgentWatcherId(
    input.ownerUserId,
    input.idempotencyKey,
  );
  const operationId = input.target.executionId?.toLowerCase() ?? null;
  const pipelineId = input.target.pipelineId ?? null;
  const label =
    input.label ??
    (operationId === null || input.pipelineName === null
      ? defaultLaterRunsWatcherLabel(pipelineId)
      : defaultRunWatcherLabel(input.pipelineName));
  const followUpInstruction = input.followUpInstruction ?? null;
  const terminalStatuses = storedTerminalStatuses(
    input.target.terminalStatuses,
  );
  return prisma.$transaction(async (tx): Promise<AgentArmedChatWatcher> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WATCHER_LOCK}, ${input.ownerUserId})`;
    const existing = await armedForKey(tx, input.ownerUserId, externalId);
    if (existing.armed !== null) return existing.armed;
    if (input.allowDuplicate !== true) {
      const duplicate = await tx.cloudAgentWatcher.findFirst({
        where: {
          destinationChatExternalId: input.destinationChatId,
          trigger: CLOUD_PIPELINE_WATCHER_TRIGGER,
          targetOperationId: operationId,
          targetPipelineId: pipelineId,
          targetTerminalStatuses: { equals: terminalStatuses },
          label,
          followUpInstruction,
          status: CloudAgentWatcherStatus.ACTIVE,
        },
        select: { externalId: true },
      });
      if (duplicate !== null) {
        await tx.cloudAgentWatcher.updateMany({
          where: { externalId: duplicate.externalId },
          data: { dedupedKeyIds: { push: externalId } },
        });
        return { watcherId: duplicate.externalId, created: false };
      }
    }
    await requireDestinationCapacity(tx, input.destinationChatId);
    const row = {
      ...unusedTargetColumns(),
      destinationChatExternalId: input.destinationChatId,
      workspaceExternalId: input.workspaceId,
      trigger: CLOUD_PIPELINE_WATCHER_TRIGGER,
      targetWorktreeExternalId: input.worktreeId,
      targetOperationId: operationId,
      targetPipelineId: pipelineId,
      armedAt: now,
      targetTerminalStatuses: terminalStatuses,
      label,
      followUpInstruction,
      ...freshArmColumns(now),
    };
    if (existing.ownRow) {
      await tx.cloudAgentWatcher.updateMany({
        where: { externalId, status: CloudAgentWatcherStatus.DELETED },
        data: { ...row, armGeneration: { increment: 1 } },
      });
    } else {
      await tx.cloudAgentWatcher.create({
        data: {
          externalId,
          ownerUserId: input.ownerUserId,
          ...row,
          createdAt: now,
        },
        select: { externalId: true },
      });
    }
    return { watcherId: externalId, created: true };
  });
}

export interface ArmCloudScheduledWakeupInput {
  readonly ownerUserId: number;
  readonly destinationChatId: string;
  readonly delaySeconds: number;
  readonly followUpInstruction?: string;
  readonly idempotencyKey: string;
  readonly now?: Date;
}

/** The label a wakeup shows, as desktop words it. */
export function defaultWakeupLabel(delaySeconds: number): string {
  return `Wake up in ${String(delaySeconds)} seconds`;
}

/** A stored wakeup's target: its delay and due time. */
function storedWakeup(row: {
  readonly wakeupDelaySeconds: number | null;
  readonly wakeupDueAt: Date | null;
}): { readonly delaySeconds: number; readonly scheduledFor: string } | null {
  return row.wakeupDelaySeconds === null || row.wakeupDueAt === null
    ? null
    : {
        delaySeconds: row.wakeupDelaySeconds,
        scheduledFor: row.wakeupDueAt.toISOString(),
      };
}

/**
 * Arm a `scheduled_wakeup` watcher (CAN-6311): one notification of the
 * destination chat once `delaySeconds` have passed. Its first and only look
 * is its due time (`nextCheckAt`), and it remembers the chat's lifecycle
 * revision, so a chat archived or deleted before then, even one restored
 * since, gets nothing.
 *
 * - A key that already armed a wakeup returns it, also after it fired; a
 *   deleted one no longer counts, and its key arms a new one under its id.
 * - While the chat has a pending wakeup (active or being delivered, armed
 *   since its last restore) with the same delay and follow-up instruction,
 *   that wakeup is returned with its original due time (`created: false`),
 *   and the key is recorded on it, as desktop dedupes.
 * - It counts against the destination chat's active watcher cap.
 */
export async function armCloudScheduledWakeup(
  input: ArmCloudScheduledWakeupInput,
): Promise<AgentArmedScheduledWakeup> {
  const now = input.now ?? new Date();
  const externalId = cloudAgentWatcherId(
    input.ownerUserId,
    input.idempotencyKey,
  );
  const followUpInstruction = input.followUpInstruction ?? null;
  const select = {
    externalId: true,
    label: true,
    wakeupDelaySeconds: true,
    wakeupDueAt: true,
  } as const;
  const armedRow = (
    row: {
      readonly externalId: string;
      readonly label: string | null;
      readonly wakeupDelaySeconds: number | null;
      readonly wakeupDueAt: Date | null;
    },
    created: boolean,
  ): AgentArmedScheduledWakeup => {
    const target = storedWakeup(row);
    if (target === null)
      throw new AgentPortError(
        'invalid_target',
        'This key already armed a watcher that is not a wakeup.',
      );
    return {
      watcherId: row.externalId,
      created,
      target,
      label: row.label ?? defaultWakeupLabel(target.delaySeconds),
    };
  };
  return prisma.$transaction(async (tx): Promise<AgentArmedScheduledWakeup> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WATCHER_LOCK}, ${input.ownerUserId})`;
    const existing = await armedForKey(tx, input.ownerUserId, externalId);
    if (existing.armed !== null) {
      const row = await tx.cloudAgentWatcher.findUnique({
        where: { externalId: existing.armed.watcherId },
        select,
      });
      if (row === null)
        throw new AgentPortError(
          'execution_failed',
          'The wakeup this call armed could not be read.',
          true,
        );
      return armedRow(row, existing.armed.created);
    }
    // The chat to wake: the owner's, live, in a live project.
    const chat = await tx.cloudChat.findFirst({
      where: {
        externalId: input.destinationChatId,
        archivedAt: null,
        purgedAt: null,
        workspace: {
          archivedAt: null,
          purgedAt: null,
          account: { userId: input.ownerUserId },
        },
      },
      select: {
        lifecycleRevision: true,
        workspace: { select: { externalId: true } },
      },
    });
    if (chat === null)
      throw new AgentPortError(
        'invalid_target',
        'This chat can no longer be woken.',
      );
    // A pending wakeup is one not delivered yet, being delivered included,
    // armed since the chat's last restore: one armed before it is dropped.
    const pending = await tx.cloudAgentWatcher.findFirst({
      where: {
        destinationChatExternalId: input.destinationChatId,
        trigger: CLOUD_SCHEDULED_WAKEUP_TRIGGER,
        wakeupDelaySeconds: input.delaySeconds,
        followUpInstruction,
        baselineStateVersion: BigInt(chat.lifecycleRevision),
        status: { in: [...LIVE_WATCHER_STATUSES] },
      },
      orderBy: { id: 'asc' },
      select,
    });
    if (pending !== null) {
      await tx.cloudAgentWatcher.updateMany({
        where: { externalId: pending.externalId },
        data: { dedupedKeyIds: { push: externalId } },
      });
      return armedRow(pending, false);
    }
    await requireDestinationCapacity(tx, input.destinationChatId);
    const dueAt = new Date(now.getTime() + input.delaySeconds * 1000);
    const label = defaultWakeupLabel(input.delaySeconds);
    const row = {
      ...unusedTargetColumns(),
      destinationChatExternalId: input.destinationChatId,
      workspaceExternalId: chat.workspace.externalId,
      trigger: CLOUD_SCHEDULED_WAKEUP_TRIGGER,
      wakeupDelaySeconds: input.delaySeconds,
      wakeupDueAt: dueAt,
      baselineStateVersion: BigInt(chat.lifecycleRevision),
      label,
      followUpInstruction,
      ...freshArmColumns(now),
      // Its only look is when it is due.
      nextCheckAt: dueAt,
    };
    if (existing.ownRow) {
      await tx.cloudAgentWatcher.updateMany({
        where: { externalId, status: CloudAgentWatcherStatus.DELETED },
        data: { ...row, armGeneration: { increment: 1 } },
      });
    } else {
      await tx.cloudAgentWatcher.create({
        data: {
          externalId,
          ownerUserId: input.ownerUserId,
          ...row,
          createdAt: now,
        },
        select: { externalId: true },
      });
    }
    return {
      watcherId: externalId,
      created: true,
      target: {
        delaySeconds: input.delaySeconds,
        scheduledFor: dueAt.toISOString(),
      },
      label,
    };
  });
}

/** A stored run watcher's target: its run, or the later runs it follows. */
export function storedRunTarget(row: {
  readonly targetOperationId: string | null;
  readonly targetPipelineId: string | null;
  readonly targetTerminalStatuses: readonly string[];
}): AgentPipelineWatcherTarget {
  const statuses = storedTerminalStatuses(
    row.targetTerminalStatuses.filter(
      (status): status is AgentPipelineTerminalStatus =>
        status === 'success' || status === 'failure' || status === 'cancelled',
    ),
  );
  return {
    ...(row.targetOperationId === null
      ? {}
      : { executionId: row.targetOperationId }),
    ...(row.targetPipelineId === null
      ? {}
      : { pipelineId: row.targetPipelineId }),
    ...(statuses.length === 0 ? {} : { terminalStatuses: statuses }),
  };
}

/**
 * The live watchers the destination chat owns, oldest first, each under the
 * target it was armed on. A row whose target can no longer be named is left
 * out; the poller fails it.
 */
export async function listCloudChatWatchers(input: {
  readonly ownerUserId: number;
  readonly destinationChatId: string;
}): Promise<AgentWatcherRecord[]> {
  const rows = await prisma.cloudAgentWatcher.findMany({
    where: {
      ownerUserId: input.ownerUserId,
      destinationChatExternalId: input.destinationChatId,
      status: { in: [...LIVE_WATCHER_STATUSES] },
    },
    select: {
      externalId: true,
      trigger: true,
      workspaceExternalId: true,
      targetChatExternalId: true,
      targetWorktreeExternalId: true,
      targetOperationId: true,
      targetPipelineId: true,
      targetTerminalStatuses: true,
      wakeupDelaySeconds: true,
      wakeupDueAt: true,
      label: true,
    },
    orderBy: { id: 'asc' },
  });
  const chatRows = rows.flatMap((row) =>
    row.targetChatExternalId === null
      ? []
      : [{ ...row, targetChatExternalId: row.targetChatExternalId }],
  );
  const targets = new Map(
    (await storedWatcherTargets(input.ownerUserId, chatRows)).map(
      (target, index) => [chatRows[index]?.externalId, target] as const,
    ),
  );
  return rows.flatMap((row): AgentWatcherRecord[] => {
    if (row.trigger === CLOUD_SCHEDULED_WAKEUP_TRIGGER) {
      const target = storedWakeup(row);
      return target === null
        ? []
        : [
            {
              watcherId: row.externalId,
              trigger: CLOUD_SCHEDULED_WAKEUP_TRIGGER,
              target,
              label: row.label,
            },
          ];
    }
    if (row.trigger === CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER) {
      return [
        {
          watcherId: row.externalId,
          trigger: CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER,
          target: {
            projectId: row.workspaceExternalId,
            ...(row.targetWorktreeExternalId === null
              ? {}
              : { taskId: row.targetWorktreeExternalId }),
          },
          label: row.label,
        },
      ];
    }
    if (row.trigger === CLOUD_PIPELINE_WATCHER_TRIGGER) {
      return [
        {
          watcherId: row.externalId,
          trigger: CLOUD_PIPELINE_WATCHER_TRIGGER,
          target: storedRunTarget(row),
          label: row.label,
        },
      ];
    }
    const target = targets.get(row.externalId);
    if (target == null) return [];
    return row.trigger === CLOUD_PROJECT_CHAT_WATCHER_TRIGGER
      ? [
          {
            watcherId: row.externalId,
            trigger: CLOUD_PROJECT_CHAT_WATCHER_TRIGGER,
            target: {
              projectId: target.workspaceId,
              taskId: target.worktreeId,
              chatId: target.chatId,
            },
            label: row.label,
          },
        ]
      : [
          {
            watcherId: row.externalId,
            trigger: CLOUD_CHAT_WATCHER_TRIGGER,
            target,
            label: row.label,
          },
        ];
  });
}

/**
 * Delete the destination chat's own active watchers. A watcher whose
 * notification is being delivered is `busy`; anything else the chat does
 * not own, or that is no longer live, is `not_found`.
 */
export async function deleteCloudChatWatchers(input: {
  readonly ownerUserId: number;
  readonly destinationChatId: string;
  readonly watcherIds: readonly string[];
}): Promise<{ watcherId: string; status: AgentWatcherDeleteStatus }[]> {
  const results: { watcherId: string; status: AgentWatcherDeleteStatus }[] = [];
  for (const watcherId of input.watcherIds) {
    results.push({
      watcherId,
      status: await deleteOne(input, watcherId),
    });
  }
  return results;
}

async function deleteOne(
  input: { readonly ownerUserId: number; readonly destinationChatId: string },
  watcherId: string,
): Promise<AgentWatcherDeleteStatus> {
  if (!isUuid(watcherId)) return 'not_found';
  const row = await prisma.cloudAgentWatcher.findFirst({
    where: {
      externalId: watcherId.toLowerCase(),
      ownerUserId: input.ownerUserId,
      destinationChatExternalId: input.destinationChatId,
    },
    select: { id: true, status: true },
  });
  if (row === null || !LIVE_WATCHER_STATUSES.includes(row.status)) {
    return 'not_found';
  }
  if (row.status === CloudAgentWatcherStatus.FIRING) return 'busy';
  const updated = await prisma.cloudAgentWatcher.updateMany({
    where: { id: row.id, status: CloudAgentWatcherStatus.ACTIVE },
    data: { status: CloudAgentWatcherStatus.DELETED },
  });
  return updated.count === 1 ? 'deleted' : 'busy';
}

/**
 * Move the live watchers that follow chats an Add repository combine moved
 * to `projectId`, the project they moved to: the watchers on those chats,
 * new-chat watchers on a moved task (CAN-6310), whose task is its root
 * chat, the moved chats' own wakeups (CAN-6311), which name their chat's
 * project, and the moved chats' own pipeline watchers (CAN-6391), since a watcher on later runs
 * matches the runs its chat's task starts by their project, which is the
 * new one from now on. A run started before the move keeps the project it
 * left, which the chat no longer reaches.
 */
export async function moveCloudAgentWatchersWithChats(
  client: WatcherClient,
  movedChatIds: readonly string[],
  projectId: string,
): Promise<number> {
  const moved = await client.cloudAgentWatcher.updateMany({
    where: {
      status: { in: [...LIVE_WATCHER_STATUSES] },
      OR: [
        { targetChatExternalId: { in: [...movedChatIds] } },
        {
          trigger: {
            in: [
              CLOUD_PIPELINE_WATCHER_TRIGGER,
              CLOUD_SCHEDULED_WAKEUP_TRIGGER,
            ],
          },
          destinationChatExternalId: { in: [...movedChatIds] },
        },
        {
          trigger: CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER,
          targetWorktreeExternalId: { in: [...movedChatIds] },
        },
      ],
    },
    data: { workspaceExternalId: projectId },
  });
  return moved.count;
}

/**
 * Bring forward the next check of every active watcher on a chat whose
 * turn just finished, so the next poll delivers without waiting out the
 * schedule. Best effort: the schedule is the backstop.
 */
export async function expediteCloudAgentWatchersForChat(
  targetChatId: string,
  now: Date = new Date(),
): Promise<number> {
  const updated = await prisma.cloudAgentWatcher.updateMany({
    where: {
      targetChatExternalId: targetChatId,
      status: CloudAgentWatcherStatus.ACTIVE,
      nextCheckAt: { gt: now },
    },
    data: { nextCheckAt: now },
  });
  return updated.count;
}
