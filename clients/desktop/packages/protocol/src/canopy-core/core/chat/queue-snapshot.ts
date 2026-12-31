import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';

const id = z.string().min(1).max(512);

/**
 * `core.chat.queue.snapshot.get` (CAN-9199 B2-A): the queued messages of
 * every chat in one worktree chat scope, as the desktop
 * `chat:queue-get-snapshot` channel reads them. Chats with an empty queue are
 * left out.
 */
export const CoreChatQueueSnapshotGetParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  /**
   * CAN-9199 CQ-2c-0: answer `runningTurns` only, with no queued rows, for a
   * reader that needs just a chat's turn key, whatever its session's grants.
   */
  runningTurnsOnly: z.literal(true).optional(),
});
export type CoreChatQueueSnapshotGetParams = z.output<
  typeof CoreChatQueueSnapshotGetParamsSchema
>;

/**
 * One chat's queue, in queue order. Each row is the host's queued message
 * view (`HostQueuedMessageView`). Host-local attachment paths and prompt
 * contexts reach only a caller that may also write the chat (`core.chat.write`,
 * Electron main's proven-peer session, which shows them in its own window);
 * every other caller reads `hasAttachments` in their place.
 */
export const CoreChatQueueSnapshotSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  queue: z.array(
    z
      .object({
        id,
        text: z.string(),
        enqueuedAtMs: z.number(),
        hasAttachments: z.literal(true).optional(),
      })
      .catchall(CanopyJsonValueSchema),
  ),
  waitingDelegationIds: z.array(id).optional(),
  restartHeldByBackgroundWork: z.literal(true).optional(),
});
export type CoreChatQueueSnapshot = z.output<
  typeof CoreChatQueueSnapshotSchema
>;

/**
 * CAN-9199 CQ-2c-0: a chat whose turn the host queue is running, named by the
 * user message that started it. Set when the turn is dispatched, so a message
 * queued behind it never changes it.
 */
const CoreChatQueueRunningTurnSchema = z.strictObject({
  chatId: id,
  userMessageId: id,
  /**
   * CAN-9910 row 35: an automation run started this turn, so nobody is
   * watching it. Absent for any other turn.
   */
  automation: z.literal(true).optional(),
});

export const CoreChatQueueSnapshotGetResultSchema = z.strictObject({
  snapshots: z.array(CoreChatQueueSnapshotSchema),
  /**
   * CAN-9199 CQ-2c-0: the chats of the scope running a queue turn, idle
   * chats left out; absent when none runs. Answered only to a
   * `runningTurnsOnly` read, so a full read keeps the v1 answer an older
   * strict reader parses.
   */
  runningTurns: z.array(CoreChatQueueRunningTurnSchema).optional(),
});
export type CoreChatQueueSnapshotGetResult = z.output<
  typeof CoreChatQueueSnapshotGetResultSchema
>;

/** The code of a snapshot this host cannot read yet (its chat host is not ready). */
export const CORE_CHAT_QUEUE_SNAPSHOT_UNAVAILABLE =
  'core.chat.queue.snapshot.unavailable';

export const CoreChatQueueSnapshotGetErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum([CORE_CHAT_QUEUE_SNAPSHOT_UNAVAILABLE]).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });
