import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';

const BOT_TASK_RESULT_MESSAGE_PREFIX = 'bot-task-result-';

export function isBotTaskResultMessageId(id: string): boolean {
  return id.startsWith(BOT_TASK_RESULT_MESSAGE_PREFIX);
}

export function botTaskResultKey(
  agentSent: AgentSentInfo | undefined,
): string | null {
  if (!agentSent || 'kind' in agentSent) return null;
  const sender = agentSent.sender;
  if (sender.kind === 'project') return `${sender.projectId}/${sender.taskId}`;
  if (sender.kind === 'bot' && isBotId(sender.botId))
    return `${projectIdForBotId(sender.botId)}/${sender.taskId}`;
  return null;
}

export interface TaskReplyRowLike {
  readonly id: string;
  readonly agentSent?: AgentSentInfo;
}

export interface TaskReplyIdentity {
  readonly key: string;
  readonly chatId: string | null;
}

export interface TaskReply {
  readonly messageId: string | null;
  readonly posted: boolean;
}

function repliesFrom(
  message: TaskReplyRowLike,
  identity: TaskReplyIdentity,
): boolean {
  if (botTaskResultKey(message.agentSent) !== identity.key) return false;
  if (identity.chatId === null) return true;
  const agentSent = message.agentSent;
  if (!agentSent || 'kind' in agentSent) return false;
  const sender = agentSent.sender;
  return (
    (sender.kind === 'project' || sender.kind === 'bot') &&
    sender.chatId === identity.chatId
  );
}

export interface TaskReplyTurnLike {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly before?: number;
}

export type TaskReplyOrdinals = Readonly<Record<string, number>>;

const pastGapsByTranscript = new WeakMap<
  readonly TaskReplyRowLike[],
  {
    readonly turns: readonly TaskReplyTurnLike[];
    readonly ordinals: TaskReplyOrdinals | undefined;
    readonly index: number;
  }
>();

export function firstIndexPastGaps(
  messages: readonly TaskReplyRowLike[],
  turns: readonly TaskReplyTurnLike[] | undefined,
  ordinals?: TaskReplyOrdinals,
): number {
  if (turns === undefined || turns.length === 0) return 0;
  const hit = pastGapsByTranscript.get(messages);
  if (hit?.turns === turns && hit.ordinals === ordinals) return hit.index;
  const ordered = [...turns].sort((left, right) => left.start - right.start);
  const headIndex = new Map<string, number>();
  messages.forEach((message, position) => headIndex.set(message.id, position));
  const firstAtOrPast = (ordinal: number): number | undefined => {
    if (ordinals === undefined) return undefined;
    const position = messages.findIndex(
      (message) => (ordinals[message.id] ?? -1) >= ordinal,
    );
    return position === -1 ? undefined : position;
  };
  let index = 0;
  for (let position = 0; position < ordered.length; position += 1) {
    const turn = ordered[position];
    const next = ordered[position + 1];
    const pastNextHead =
      next === undefined
        ? messages.length
        : (headIndex.get(next.id) ?? messages.length);
    if (turn.before !== undefined)
      index = Math.max(index, firstAtOrPast(turn.before) ?? pastNextHead);
    if (next !== undefined && turn.end < next.start)
      index = Math.max(index, pastNextHead);
  }
  pastGapsByTranscript.set(messages, { turns, ordinals, index });
  return index;
}

const repliesByTranscript = new WeakMap<
  readonly TaskReplyRowLike[],
  Map<string, TaskReply | null>
>();

export function findTaskReply(
  messages: readonly TaskReplyRowLike[],
  identity: TaskReplyIdentity,
  pastGapsFrom = 0,
): TaskReply | null {
  let cached = repliesByTranscript.get(messages);
  if (!cached) {
    cached = new Map();
    repliesByTranscript.set(messages, cached);
  }
  const cacheKey = `${identity.key}\n${identity.chatId ?? ''}\n${pastGapsFrom}`;
  const hit = cached.get(cacheKey);
  if (hit !== undefined) return hit;
  let latestIndex = -1;
  let posted = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!repliesFrom(message, identity)) continue;
    if (latestIndex === -1) latestIndex = index;
    if (isBotTaskResultMessageId(message.id)) {
      posted = true;
      break;
    }
  }
  const reply =
    latestIndex === -1
      ? null
      : {
          messageId:
            latestIndex >= pastGapsFrom ? messages[latestIndex].id : null,
          posted,
        };
  cached.set(cacheKey, reply);
  return reply;
}
