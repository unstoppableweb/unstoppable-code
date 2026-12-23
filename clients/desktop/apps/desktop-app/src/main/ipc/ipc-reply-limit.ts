import type { AppErrorCopy } from '@canopy/protocol/app-errors';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { IPC_PRIVATE_CHANNELS } from './channel-policy';
import { estimateIpcReplyBytes } from './ipc-reply-size';

/**
 * The most one invoke reply may take (CAN-9912), the same as one message to a
 * paired computer. Electron serializes a reply into one buffer that it grows
 * several times over at a time; a request past about 2 GiB ends the process,
 * and no JavaScript can catch that. A reply near 540 MB may already get there.
 */
export const IPC_REPLY_LIMIT_BYTES = 256 * 1024 * 1024;

const WARNING_WINDOW_MS = 60_000;
/** When each source was last logged; it holds registered channels only. */
const warnedAt = new Map<string, number>();

/** Fixed text: it says nothing about what the reply held. */
export class IpcReplyTooLargeError extends Error {
  static readonly copy: AppErrorCopy = {
    title: "Couldn't load this because it's too large.",
    description:
      'If you were making a change, check whether it was saved before you try again.',
  };

  constructor() {
    super('The result is too large to send to the window.');
    this.name = 'IpcReplyTooLargeError';
  }
}

/**
 * Returns `reply` unchanged, or throws {@link IpcReplyTooLargeError} when it
 * is over the limit. If the size can't be worked out, the reply goes on to
 * Electron as before. Each channel is logged at most once a minute.
 */
export function refuseOversizedIpcReply<Reply>(
  channel: string,
  reply: Reply,
  limitBytes = IPC_REPLY_LIMIT_BYTES,
): Reply {
  let estimatedBytes: number;
  try {
    estimatedBytes = estimateIpcReplyBytes(reply, limitBytes);
  } catch {
    return reply;
  }
  if (estimatedBytes <= limitBytes) return reply;
  const source = IPC_PRIVATE_CHANNELS.has(channel) ? 'ipc' : `ipc:${channel}`;
  const now = Date.now();
  if (now - (warnedAt.get(source) ?? -Infinity) >= WARNING_WINDOW_MS) {
    warnedAt.set(source, now);
    logMainProcessWarn('[ipc] reply refused: too large to send', {
      source,
      // Counting stops at the limit, so the reply is at least this large.
      estimatedBytes,
      limitBytes,
    });
  }
  throw new IpcReplyTooLargeError();
}
