import { Buffer } from 'node:buffer';
import type {
  CloudAgentTask,
  CloudCoreSessionDetail,
} from '@/lib/cloud/core-wire';
import { conversationTurnIdOf } from '@/lib/cloud/core-wire';
import type { CloudChatInteraction } from '@/lib/cloud/agent-interaction-wire';
import {
  type ConversationSnapshot,
  type ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import { cloudWatcherFiredFromContext } from '@/lib/cloud/cloud-hidden-context';
import {
  parseAgentSentInfo,
  isExternalAgentSent,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  type ChatSettings,
  type Question,
  questionSchema,
  type TaskOrigin,
  type TurnSummary,
} from '@canopy/protocol/portable-tasks';
import type {
  HostChatSummary,
  HostTaskQueueItem,
} from '../../host-wire/task-chat';
import { projectCloudChatActivity } from './chat-activity';
import { cloudQuestionId } from './chat-question';
import { cloudSafeName, derivedCloudId } from './common';
import {
  boundQuestionForRead,
  truncateReadText,
} from '../hosts/read-result-budget';

type CloudChatSession = Pick<CloudCoreSessionDetail, 'activeTurnId' | 'status'>;

function textBlockText(block: unknown): string {
  if (
    typeof block !== 'object' ||
    block === null ||
    Array.isArray(block) ||
    !('text' in block) ||
    typeof block.text !== 'string'
  ) {
    return '';
  }

  if (!('type' in block) || block.type !== 'text') return '';
  return block.text;
}

export function extractCloudText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textBlockText).join('');
  return textBlockText(content);
}

export function truncateCloudText(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const byteLimit = Number.isFinite(maxBytes)
    ? Math.max(0, Math.floor(maxBytes))
    : 0;
  if (Buffer.byteLength(text, 'utf8') <= byteLimit) {
    return { text, truncated: false };
  }

  let result = '';
  let byteLength = 0;
  for (const character of text) {
    const characterByteLength = Buffer.byteLength(character, 'utf8');
    if (byteLength + characterByteLength > byteLimit) break;
    result += character;
    byteLength += characterByteLength;
  }

  return { text: result, truncated: true };
}

function compareQueueOrder(left: string, right: string): number {
  const normalizedLeft = left.replace(/^0+(?=\d)/u, '');
  const normalizedRight = right.replace(/^0+(?=\d)/u, '');
  if (normalizedLeft.length !== normalizedRight.length) {
    return normalizedLeft.length - normalizedRight.length;
  }
  return normalizedLeft.localeCompare(normalizedRight);
}

function latestTurn(
  snapshot: ConversationSnapshot | null | undefined,
): ConversationTurn | null {
  let latest: ConversationTurn | null = null;
  for (const turn of snapshot?.turns ?? []) {
    if (
      latest === null ||
      compareQueueOrder(turn.queueOrder, latest.queueOrder) > 0
    ) {
      latest = turn;
    }
  }
  return latest;
}

function isoDateOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function turnStatus(
  status: ConversationTurn['status'],
  session: CloudChatSession | null | undefined,
  turnId: string,
): TurnSummary['status'] {
  switch (status) {
    case 'QUEUED':
      return 'queued';
    case 'RUNNING': {
      const activeTurnId = session?.activeTurnId;
      return session?.status === 'WAITING_FOR_USER' &&
        activeTurnId !== undefined &&
        conversationTurnIdOf(activeTurnId) === turnId
        ? 'waiting_for_input'
        : 'running';
    }
    case 'COMPLETED':
      return 'complete';
    case 'FAILED':
      return 'failed';
    case 'INTERRUPTED':
    case 'CANCELLED':
      return 'cancelled';
  }
}

function turnOutcome(
  status: ConversationTurn['status'],
): TurnSummary['outcome'] {
  switch (status) {
    case 'COMPLETED':
      return 'complete';
    case 'FAILED':
      return 'failed';
    case 'INTERRUPTED':
    case 'CANCELLED':
      return 'cancelled';
    case 'QUEUED':
    case 'RUNNING':
      return null;
  }
}

function projectLastTurn(
  chatId: string,
  session: CloudChatSession | null | undefined,
  snapshot: ConversationSnapshot | null | undefined,
): TurnSummary | null {
  const turn = latestTurn(snapshot);
  if (turn === null) return null;

  const assistantMessage =
    turn.assistantMessageId === null
      ? undefined
      : snapshot?.messages.find(
          (message) =>
            message.id === turn.assistantMessageId &&
            message.role === 'ASSISTANT',
        );
  const finalMessageSummary =
    assistantMessage === undefined
      ? null
      : truncateCloudText(extractCloudText(assistantMessage.content), 2000)
          .text;

  return {
    turnId: derivedCloudId('turn', chatId, turn.turnId),
    status: turnStatus(turn.status, session, turn.turnId),
    startedAt: isoDateOrNull(turn.startedAt),
    finalMessageSummary,
    outcome: turnOutcome(turn.status),
    endedAt: isoDateOrNull(turn.completedAt),
    environment: null,
  };
}

function projectPendingQuestion(
  chatId: string,
  interactions: readonly CloudChatInteraction[] | undefined,
): Question | null {
  if (interactions === undefined) return null;
  const questionInteractions = interactions.filter(
    (interaction) => interaction.kind === 'question',
  );
  if (questionInteractions.length !== 1) return null;

  const interaction = questionInteractions[0];
  if (interaction === undefined || interaction.questions.length !== 1) {
    return null;
  }
  const question = interaction.questions[0];
  if (question === undefined) return null;

  const parsed = questionSchema.safeParse({
    questionId: cloudQuestionId(chatId, interaction.id),
    prompt: truncateReadText(question.question, 8000),
    options: question.options.slice(0, 100).map((label, optionIndex) => ({
      optionIndex,
      label: truncateReadText(label, 500),
    })),
    allowOther: question.allowOther ?? false,
    multiSelect: question.multiSelect ?? false,
  });
  return parsed.success ? boundQuestionForRead(parsed.data) : null;
}

function projectSettings(
  settings: ChatSettings | null | undefined,
): ChatSettings {
  if (settings === undefined || settings === null) return {};
  return {
    ...(settings.model === undefined ? {} : { model: settings.model }),
    ...(settings.auto === undefined ? {} : { auto: settings.auto }),
    ...(settings.providerType === undefined
      ? {}
      : { providerType: settings.providerType }),
    ...(settings.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: settings.thinkingLevel }),
    ...(settings.speed === undefined ? {} : { speed: settings.speed }),
    ...(settings.planMode === undefined ? {} : { planMode: settings.planMode }),
    ...(settings.plugins === undefined
      ? {}
      : { plugins: [...settings.plugins] }),
  };
}

export interface ProjectCloudChatInput {
  readonly chat: {
    readonly chatId: string;
    readonly taskId: string;
    readonly ownerUserId: string;
    readonly title: string | null;
    readonly origin?: TaskOrigin | null;
    readonly settings?: ChatSettings | null;
    readonly archived: boolean;
  };
  readonly coreSession?: CloudCoreSessionDetail | null;
  readonly conversationSnapshot?: ConversationSnapshot | null;
  readonly interactions?: readonly CloudChatInteraction[];
  readonly backgroundTasks?: readonly CloudAgentTask[];
  readonly watcherCount?: number;
  readonly observedAt: string;
}

export function projectCloudChat(
  input: ProjectCloudChatInput,
): HostChatSummary {
  const { chat } = input;
  const interactions = input.interactions;

  return {
    host: 'linux-managed',
    taskId: chat.taskId,
    chatId: chat.chatId,
    title: cloudSafeName(chat.title ?? '', 'Untitled chat', 256),
    activity: projectCloudChatActivity(input),
    pendingQuestion: projectPendingQuestion(chat.chatId, interactions),
    lastTurn: projectLastTurn(
      chat.chatId,
      input.coreSession,
      input.conversationSnapshot,
    ),
    lifecycle: chat.archived ? 'archived' : 'active',
    origin: chat.origin ?? { kind: 'user', userId: chat.ownerUserId },
    settings: projectSettings(chat.settings),
    steering: { steer: false, interrupt: true },
    source: 'live',
    observedAt: isoDateOrNull(input.observedAt),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEditHeld(turn: ConversationTurn): boolean {
  const extra = isRecord(turn) ? turn : undefined;
  const editHold = extra?.['editHold'];
  return (
    (editHold !== undefined && editHold !== null && editHold !== false) ||
    turn.waitingReason === 'edit_hold'
  );
}

function queueOrigin(
  turn: ConversationTurn,
  message: ConversationSnapshot['messages'][number],
  connectionId: string,
): HostTaskQueueItem['origin'] {
  const sender = parseAgentSentInfo(message.sender);
  if (
    sender !== null &&
    isExternalAgentSent(sender) &&
    sender.connectionId === connectionId
  ) {
    return 'this_connection';
  }

  if (cloudWatcherFiredFromContext(message.additionalContext) !== undefined) {
    return 'watcher';
  }

  if (sender !== null) return 'agent';

  return turn.origin === 'task_notification' ? 'automation' : 'person';
}

function queueState(
  turn: ConversationTurn,
  session: CloudCoreSessionDetail | null | undefined,
): HostTaskQueueItem['state'] {
  if (isEditHeld(turn)) return 'editing';

  const activeTurnId = session?.activeTurnId;
  if (
    session?.status === 'CONTINUE_REQUESTED' &&
    activeTurnId !== undefined &&
    conversationTurnIdOf(activeTurnId) === turn.turnId
  ) {
    return 'steering';
  }
  return 'queued';
}

function queueWaitingReason(
  turn: ConversationTurn,
): HostTaskQueueItem['waitingReason'] | undefined {
  switch (turn.waitingReason) {
    case 'turn':
    case 'setup':
    case 'steer_unavailable':
    case 'background_work':
      return turn.waitingReason;
    default:
      return undefined;
  }
}

export interface ProjectCloudQueueInput {
  readonly chatId: string;
  readonly connectionId: string;
  readonly conversationSnapshot?: ConversationSnapshot | null;
  readonly rawCoreSession?: CloudCoreSessionDetail | null;
}

export function projectCloudQueue(
  input: ProjectCloudQueueInput,
): HostTaskQueueItem[] {
  const snapshot = input.conversationSnapshot;
  if (snapshot === undefined || snapshot === null) return [];

  const items: HostTaskQueueItem[] = [];
  for (const turn of snapshot.turns) {
    if (turn.status !== 'QUEUED') continue;

    const userMessage = snapshot.messages.find(
      (message) => message.id === turn.userMessageId && message.role === 'USER',
    );
    if (userMessage === undefined) continue;

    const enqueuedAt = isoDateOrNull(userMessage.createdAt);
    if (enqueuedAt === null) continue;
    const previewResult = truncateCloudText(
      extractCloudText(userMessage.content),
      2000,
    );
    const preview = previewResult.truncated
      ? truncateReadText(
          previewResult.text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ''),
          2000,
          true,
        )
      : previewResult.text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '');

    items.push({
      queuedMessageId: turn.turnId,
      preview,
      state: queueState(turn, input.rawCoreSession),
      origin: queueOrigin(turn, userMessage, input.connectionId),
      canSteer: false,
      enqueuedAt,
      ...(queueWaitingReason(turn) === undefined
        ? {}
        : { waitingReason: queueWaitingReason(turn) }),
    });
  }
  return items;
}
