import type { AppErrorCopy } from '@canopy/protocol/app-errors';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { IPC_PRIVATE_CHANNELS } from './channel-policy';
import { estimateIpcReplyBytes } from './ipc-reply-size';

export const IPC_REPLY_LIMIT_BYTES = 256 * 1024 * 1024;

const WARNING_WINDOW_MS = 60_000;
const warnedAt = new Map<string, number>();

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
      estimatedBytes,
      limitBytes,
    });
  }
  throw new IpcReplyTooLargeError();
}
