import { canopyInternalError } from '@canopy/core-runtime/runtime/errors';
import type {
  ChatQueueUpdatedEvent,
  ChatStateSnapshot,
  HostQueuedMessageView,
} from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { logMainProcessError } from '../lib/main-process-logging';
import { isDaemonRoutableChatWriteCaller } from './daemon-routable-caller';

type DaemonQueues = CanopyQueryResult<'core.chat.queue.snapshot.get'>;

function isQueuedMessageView(row: unknown): row is HostQueuedMessageView {
  return (
    typeof row === 'object' &&
    row !== null &&
    'id' in row &&
    typeof row.id === 'string' &&
    'text' in row &&
    typeof row.text === 'string' &&
    'enqueuedAtMs' in row &&
    typeof row.enqueuedAtMs === 'number' &&
    'origin' in row &&
    (row.origin === 'desktop' || row.origin === 'portal')
  );
}

function queueView({
  queue,
  ...chat
}: DaemonQueues['snapshots'][number]): ChatQueueUpdatedEvent {
  return {
    ...chat,
    queue: queue.map((row: unknown) => {
      if (isQueuedMessageView(row)) return row;
      throw canopyInternalError('The daemon returned an invalid queued row.');
    }),
  };
}

export function readsDaemonQueueView(caller: CanopyCallerDescriptor): boolean {
  const writer: boolean = isDaemonRoutableChatWriteCaller(caller);
  return writer && caller.grants.includes('core.chat.write');
}

export async function withDaemonQueueView(
  state: ChatStateSnapshot,
  read: () => Promise<DaemonQueues>,
): Promise<ChatStateSnapshot> {
  try {
    const { snapshots } = await read();
    return { ...state, queue: snapshots.map(queueView) };
  } catch (error) {
    logMainProcessError('Queued messages could not be read.', error);
    return state;
  }
}
