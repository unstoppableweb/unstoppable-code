import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';

/**
 * Task results a Bot chat shows (CAN-8875): main posts a Bot-started task's
 * reply into the Bot chat as a row with this id prefix
 * (`@canopy/core-runtime/node/bots/task-result-delivery`, which owns the same constant).
 */
const BOT_TASK_RESULT_MESSAGE_PREFIX = 'bot-task-result-';

export function isBotTaskResultMessageId(id: string): boolean {
  return id.startsWith(BOT_TASK_RESULT_MESSAGE_PREFIX);
}

/** `<project id>/<task id>`, the key the inline work card reads its status by. */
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

/** A transcript row as the resolver reads it. */
export interface TaskReplyRowLike {
  readonly id: string;
  readonly agentSent?: AgentSentInfo;
}

/**
 * The full identity of the task chat a work card started: its
 * `<project id>/<task id>` key and, when the receipt names it, the task chat's
 * id. Sibling chats of one task share the key, so the chat id tells them apart.
 */
export interface TaskReplyIdentity {
  readonly key: string;
  readonly chatId: string | null;
}

/** What a transcript holds of one task chat's replies. */
export interface TaskReply {
  /**
   * The latest reply: a posted result row or a message the task sent here
   * itself (`projects.send_message`). Both are user rows with the task's
   * `agentSent` sender. Null when the transcript may miss a newer reply.
   */
  readonly messageId: string | null;
  /** Whether a posted result row (CAN-8875) is among the replies. */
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

/** A transcript turn summary as the resolver reads it. */
export interface TaskReplyTurnLike {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  /** Set when rows inside the turn are not loaded (a sparse preview). */
  readonly before?: number;
}

/** Each loaded row's transcript ordinal, by message id (the window's map). */
export type TaskReplyOrdinals = Readonly<Record<string, number>>;

const pastGapsByTranscript = new WeakMap<
  readonly TaskReplyRowLike[],
  {
    readonly turns: readonly TaskReplyTurnLike[];
    readonly ordinals: TaskReplyOrdinals | undefined;
    readonly index: number;
  }
>();

/**
 * The first index of `messages` with no unloaded row after it. A loaded
 * window can miss rows newer than rows it holds: the middle of a long turn
 * shown as a sparse preview, and the turns between the latest human turn,
 * kept below the window, and the window itself (a hole between two turns'
 * ordinals). A gap hides only the rows older than its unloaded range: a
 * sparse turn's gap ends at its `before` (its loaded tail starts there), a
 * hole ends at the next turn's start. A row before this index may have a
 * newer row the window lacks. Without turn summaries the window is a
 * contiguous suffix, so every row qualifies.
 */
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
  // Rows are in ordinal order, so the first row known to be at or past
  // `ordinal` starts the rows newer than a gap ending there. Rows with no
  // known ordinal are placed beside their neighbours and prove nothing.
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
    // Every row from the next turn's head on is newer than a gap in this
    // turn or after it. Without a next turn, or with its head unloaded,
    // nothing provably is.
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

/**
 * The one resolver for a work card's reply (CAN-9060): the replies of the task
 * chat `identity` names in the transcript `messages` shown, live or archived.
 * `pastGapsFrom` is `firstIndexPastGaps` of that transcript: a reply before it
 * is not provably the latest, so it gives no View target (`messageId` null)
 * rather than an older reply. Cached per messages array: a transcript
 * replaces the array on every change, so a cached answer is current.
 */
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
