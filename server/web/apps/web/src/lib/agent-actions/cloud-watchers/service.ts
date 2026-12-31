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
export const CLOUD_PROJECT_CHAT_WATCHER_TRIGGER =
  'project_task_chat_completion';
export const CLOUD_PROJECT_NEW_CHAT_WATCHER_TRIGGER =
  'project_new_chat_started';
export const CLOUD_PIPELINE_WATCHER_TRIGGER = 'worktree_pipeline_completion';
export const CLOUD_SCHEDULED_WAKEUP_TRIGGER = 'scheduled_wakeup';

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
export const CLOUD_AGENT_WATCHER_TTL_MS = 24 * 60 * 60 * 1000;
export const CLOUD_AGENT_WATCHER_DESTINATION_CAP = 20;
export const CLOUD_AGENT_WATCHER_FIRST_CHECK_DELAY_MS = 15_000;

const WATCHER_LOCK = 3060;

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

export function isLiveCoreSession(session: CloudCoreSessionDetail): boolean {
  return (
    session.activeTurnId !== undefined ||
    LIVE_SESSION_STATUSES.has(session.status.toUpperCase())
  );
}

const STARTING_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'QUEUED',
  'STARTING',
  'CONTINUE_REQUESTED',
]);

export function isCoreTurnRunning(session: CloudCoreSessionDetail): boolean {
  return (
    session.activeTurnId !== undefined ||
    STARTING_SESSION_STATUSES.has(session.status.toUpperCase())
  );
}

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

export interface WatcherTargetBaseline {
  readonly stateVersion: bigint;
  readonly turnId: string | null;
  readonly sessionStatus: string | null;
  readonly queueOrder: bigint | null;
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

export interface WatcherTargetSession {
  readonly accountId: string;
  readonly sessionId: string;
  readonly protocolVersion: number | null;
}

export const CLOUD_AGENT_WATCHER_MESSAGE_WINDOW = 20;

export interface ArmCloudChatWatcherInput {
  readonly ownerUserId: number;
  readonly destinationChatId: string;
  readonly target: AgentChatWatcherTarget;
  readonly trigger?: CloudChatTurnWatcherTrigger;
  readonly label?: string;
  readonly followUpInstruction?: string;
  readonly allowDuplicate?: boolean;
  readonly armForNextCompletion: boolean;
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

const LABEL_COLUMN_WIDTH = 256;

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
  readonly target: AgentProjectChatScope;
  readonly scopeTitle: string | null;
  readonly label?: string;
  readonly followUpInstruction?: string;
  readonly allowDuplicate?: boolean;
  readonly idempotencyKey: string;
  readonly now?: Date;
}

export function defaultNewChatWatcherLabel(scopeTitle: string | null): string {
  const title = scopeTitle?.trim();
  return boundText(
    `New chat: ${title && title.length > 0 ? title : 'untitled project'}`,
    LABEL_COLUMN_WIDTH,
  );
}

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

export interface StoredWatcherTarget {
  readonly workspaceExternalId: string;
  readonly targetChatExternalId: string;
  readonly targetWorktreeExternalId: string | null;
}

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
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly target: AgentPipelineWatcherTarget;
  readonly pipelineName: string | null;
  readonly label?: string;
  readonly followUpInstruction?: string;
  readonly allowDuplicate?: boolean;
  readonly idempotencyKey: string;
  readonly now?: Date;
}

export function defaultRunWatcherLabel(pipelineName: string): string {
  const name = pipelineName.trim();
  return boundText(
    `Workflow run: ${name.length > 0 ? name : 'untitled workflow'}`,
    LABEL_COLUMN_WIDTH,
  );
}

export function defaultLaterRunsWatcherLabel(
  pipelineId: string | null,
): string {
  return boundText(
    pipelineId === null ? 'Workflow runs' : `Workflow runs: ${pipelineId}`,
    LABEL_COLUMN_WIDTH,
  );
}

export function reportedPauseEntry(
  executionId: string,
  pauseKey: string,
): string {
  return `${executionId.toLowerCase()}:${pauseKey}`;
}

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

export function defaultWakeupLabel(delaySeconds: number): string {
  return `Wake up in ${String(delaySeconds)} seconds`;
}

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
